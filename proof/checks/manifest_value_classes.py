"""The value classes the manifest check reads of a use (plan decision 6: one entry per value class).

An inventory entry names surface keys and, where the inventory splits an item
by value (its rule 3), the value class it covers: ``questions/long-xsd-long``
covers an ``<input>`` whose bind type is ``xsd:long`` among the uses of
``jr-control:input``, which other entries' classes share. Which class a use
falls in is read here from what the manifest check parsed of the export
(``proof.checks.manifest_usage``): each use carries where it sits (``Use.at``),
an element of a parsed XForm or suite (``XmlAt``), a slot of the app JSON
(``JsonAt``) or a CSQL string HQ's parser read (``CsqlAt``), and a reader
(``VALUE_CLASSES``, by the entry's id) tells whether that use falls in its
REFUSED entry's class: True, False, or None where the export alone does not
say. An allowing entry's class is never read: it is the rest of its key's
values (``manifest_usage.standing``). A HELD-NEW entry that splits one value
of a key an allowing entry also names, by that value's grammar or bound, has
a reader too, which decides by the use's own value and the objects or
elements that hold it: a use it takes is one Nova does not hold yet.

Each reader follows its inventory row and, where the row names a reader of
the value, that reader's own test at source: Core's parser for an XForm's
structure and types (``XFormParser``), Vellum's parser for what a save keeps
(``parser.js``, ``saveToCase.js``, ``modeliteration.js``), HQ's for what its
build and search read. A row's class is about an app's source as HQ holds
it; what HQ's build adds to that source (its meta block and the case blocks
``XForm.add_case_and_meta`` writes, which Nova's local archives carry as
HQ's build does) is the build's, in no source class.
"""

from __future__ import annotations

from collections import Counter

import hashlib
import json
import html
import re
import posixpath
import unicodedata
from dataclasses import dataclass, replace
from functools import cache, cached_property
from pathlib import Path

from lxml import etree

from proof.checks.case_property_names import (
    SERVER_ORDER_RECORD_KEYS, SERVER_SEARCH_DEVICE_ONLY_KEYS, SAVE_TO_CASE_RESERVED_UPDATE_KEYS,
    order_key_reserved, searchable_order_key,
)
from proof.checks.case_property_grammar import (
    AUTHORED_CASE_PROPERTY_NAME, CORE_NAME_RANGES, HQ_CASE_RESERVED_WORDS, HQ_PROPERTY, NOT_CANONICAL_STANDARD_NAMES,
    RESERVED_CASE_PROPERTIES, worker_action_key_refused, worker_block_row_refused,
)
from proof.checks.case_property_grammar import android_unicode_property as _android_unicode_property
from proof.checks.case_property_grammar import core_name_character as _core_name_character
from proof.checks.case_property_grammar import hq_build_refuses_action_key as _hq_build_refuses_key
from proof.checks.case_property_grammar import no_worker_property as _no_worker_property
from proof.checks.case_property_grammar import non_ascii_core_name as _non_ascii_core_name
from proof.checks.case_property_grammar import worker_name_ranges as _worker_name_ranges
from proof.checks.compare.app_strings import is_locale_file_key
from proof.checks.compare.names import nova_name
from proof.checks.xpath_tree import tree as core_xpath_tree
from proof.observe.manifest import CSQL_HOLES, expression_tree, form_language_profiles, hashtag_tree
from proof.rules._xpath import spans as xpath_spans
from proof.rules._xpath import tokens as xpath_tokens

XFORMS = "http://www.w3.org/2002/xforms"
XHTML = "http://www.w3.org/1999/xhtml"
JAVAROSA = "http://openrosa.org/javarosa"
VELLUM = "http://commcarehq.org/xforms/vellum"
OPENDATAKIT = "http://opendatakit.org/xforms"
OPENROSA = "http://openrosa.org/jr/xforms"
CASE = "http://commcarehq.org/case/transaction/v2"

# The controls Core's XFormParser hands a bind's node to (its control handlers), by local name.
SELECTS = frozenset({"select", "select1"})
# The project-space flag under which HQ's build writes no index from a child case to a parent of its own type
# (``corehq/toggles/__init__.py::DONT_INDEX_SAME_CASETYPE``).
DONT_INDEX_SAME_CASETYPE = "DONT_INDEX_SAME_CASETYPE"


# Where a use sits ------------------------------------------------------------


@dataclass(frozen=True, eq=False)
class XmlAt:
    """A use in a parsed XML artifact: its document (``Form`` or ``Runtime``), the element and, for an
    attribute's use, the attribute's name as lxml spells it."""

    document: object
    element: object
    attribute: str | None = None


@dataclass(frozen=True, eq=False)
class JsonAt:
    """A use in an app JSON: the app (``App``), the schema objects from the root down to the slot's own, each
    ``(class, object)``, and the slot's key (None where the use is the object itself). A Basic answer write also
    carries its own parsed form source, where the referenced question and its type are declared."""

    app: object
    scope: tuple
    key: str | None = None
    own_xform: Form | None = None
    # Android's lookup mode at this use, even when judged apart from the built app.
    legacy_lookup: bool = False

    @property
    def owner(self):
        return self.scope[-1][1]

    @property
    def value(self):
        return self.owner.get(self.key) if self.key is not None else self.owner

    def nearest(self, *classes):
        """The innermost object of one of the classes, or None."""
        return next((value for cls, value in reversed(self.scope) if cls in classes), None)


@dataclass(frozen=True, eq=False)
class CsqlAt:
    """A use in a CSQL string a search can send: the string and what HQ's CSQL parser read in it
    (``proof.observe.manifest.csql_reading``)."""

    string: str
    reading: tuple


# The documents a use sits in ---------------------------------------------------


def _local(element):
    return etree.QName(element).localname


def _children(element):
    return [child for child in element if isinstance(child.tag, str)]


def _core_control_path(control):
    """The attribute Core binds a body element to its node by, and its text: ``bind`` wherever the element holds
    one, else a repeat's ``nodeset`` and any other element's ``ref`` (``XFormParser.parseControl`` and
    ``parseGroup`` read ``bind`` first, a repeat's ``nodeset`` alone and a group's or a question's ``ref`` alone;
    the reader's ``xform/body.ts::coreControlPath``), as ``(attribute, text)``; None where it holds none of them. A
    group holding only ``nodeset`` binds no node of its own, and a question holding only ``nodeset`` none."""
    bind = control.get("bind")
    if bind is not None:
        return "bind", bind
    attribute = "nodeset" if _local(control) == "repeat" else "ref"
    text = control.get(attribute)
    return None if text is None else (attribute, text)


def scanned_instance_names(text):
    """HQ suite_xml/post_process/instances.py::get_instance_names on one emitted XPath or full XForm."""
    return set(re.findall(r"""instance\(\s*['"]([\w\-:]+)['"]\s*\)""", html.unescape(text)))


class Form:
    """One XForm as the value classes read it: its tree and, built once, the relations its readers follow (a
    control to its bind, a path to its instance node). Paths are matched as the text HQ, Vellum and Nova
    write them, absolute from the data root (``/data/q``, ``/data/q/@x``); a ``ref`` or ``nodeset`` written any
    other way names no node here, and a reader that needs one says None."""

    kind = "xform"

    def __init__(self, root, artifact):
        self.root = root
        self.artifact = artifact
        self.readings = None  # proof.checks.manifest_usage.Readings, once the check reads the observation's
        self.app_form = None  # (App, its form object) where an app JSON carries the form
        self.scans = {}  # per-language-profile readings from HQ's pre-factory pipeline
        self.read_built_instances = None  # lazily, for an undeclared read in an actual HQ build
        self.case_types = None  # the document's declared types, or the optional metadata a control retained
        # The suites (their roots) whose entries open the form, where the check reads any: HQ's builds of an app
        # JSON's upload, or a local archive's own suite (``manifest_usage.link_entry_suites``).
        self.entry_suites = ()

    @cached_property
    def scanned_instance_ids(self):
        """The names HQ actually scanned on every installed language profile of this source."""
        if self.app_form is None:
            return set()
        from proof.checks.manifest_usage import ObservationMissing

        app, _ = self.app_form
        sets = []
        for key in form_language_profiles(app.doc):
            if key not in self.scans:
                raise ObservationMissing(f"The manifest observation lacks the built form instance scan for {self.artifact}, languages {key}")
            sets.append(set(self.scans[key].get("names", [])))
        names = set.intersection(*sets) if sets else set()
        if self.model is not None:
            names -= {element.get("id") for element in self.model if element.tag in ("instance", f"{{{XFORMS}}}instance")}
        return names

    @cached_property
    def built_instances(self):
        return self.read_built_instances() if self.read_built_instances is not None else ()

    @cached_property
    def working_instances(self):
        """External declarations present in every recorded build and available across language profiles.
        A declaration present without a default-profile scan was added by HQ's concrete form build."""
        if not self.built_instances or self.app_form is None:
            return {}
        app, form = self.app_form
        first_profile = next(iter(form_language_profiles(app.doc)), None)
        default_scan = set(self.scans.get(first_profile, {}).get("names", []))
        all_profiles = self.scanned_instance_ids
        direct = {"commcaresession"}
        actions = form.get("actions") or {}
        if form.get("doc_type") == "Form" and (
            (_requires(form) != "none" and (actions.get("case_preload") or {}).get("preload"))
            or (actions.get("usercase_preload") or {}).get("preload")
        ):
            direct.add("casedb")
        if form.get("doc_type") == "AdvancedForm" and any(
            isinstance(load, dict) and load.get("preload") for load in actions.get("load_update_cases") or []
        ):
            direct.add("casedb")
        return {
            name: source
            for name, source in self.built_instances[0].items()
            if (name in direct or name in all_profiles or name not in default_scan)
            and all(instances.get(name) == source for instances in self.built_instances[1:])
        }

    @cached_property
    def xmlns(self):
        """The form's namespace: its data root's, which a suite entry's ``<form>`` names."""
        return etree.QName(self.data_root).namespace if self.data_root is not None else None

    @cached_property
    def head(self):
        return self.root.find(f"{{{XHTML}}}head")

    @cached_property
    def model(self):
        """The model Core reads: the head's first XForms ``<model>``."""
        return self.head.find(f"{{{XFORMS}}}model") if self.head is not None else None

    @cached_property
    def data_root(self):
        """The main instance's root: the model's first instance's first element."""
        if self.model is None:
            return None
        instance = self.model.find(f"{{{XFORMS}}}instance")
        children = _children(instance) if instance is not None else []
        return children[0] if children else None

    @cached_property
    def nodes(self):
        """Each node of the main instance by its absolute path: an element, or ``(element, attribute)``."""
        found = {}
        if self.data_root is None:
            return found

        def walk(element, path):
            found.setdefault(path, element)
            for attribute in element.attrib:
                if etree.QName(attribute).namespace is None:
                    found.setdefault(f"{path}/@{attribute}", (element, attribute))
            for child in _children(element):
                walk(child, f"{path}/{_local(child)}")

        walk(self.data_root, f"/{_local(self.data_root)}")
        return found

    @cached_property
    def paths(self):
        """Each element of the main instance's path (the inverse of ``nodes``)."""
        return {node: path for path, node in self.nodes.items() if not isinstance(node, tuple)}

    def node(self, path):
        return self.nodes.get((path or "").strip())

    @cached_property
    def binds(self):
        """The model's binds by their nodeset's text."""
        found = {}
        for bind in self.model.iterfind(f"{{{XFORMS}}}bind") if self.model is not None else ():
            if bind.get("nodeset"):
                found.setdefault(bind.get("nodeset").strip(), []).append(bind)
        return found

    @cached_property
    def binds_by_id(self):
        found = {}
        for binds in self.binds.values():
            for bind in binds:
                if bind.get("id"):
                    found.setdefault(bind.get("id"), bind)
        return found

    @cached_property
    def controls(self):
        """The body's elements that name a node, by the text of the path Core binds each to (``control_path``)."""
        found = {}
        body = self.root.find(f"{{{XHTML}}}body")
        for element in body.iter() if body is not None else ():
            if not isinstance(element.tag, str):
                continue
            path = self.control_path(element)
            if path:
                found.setdefault(path, []).append(element)
        return found

    def bind(self, path):
        """The bind Core applies to a path's node: the last of the binds naming it (``XFormParser.parseBind``
        applies each in turn)."""
        binds = self.binds.get((path or "").strip())
        return binds[-1] if binds else None

    def control_path(self, control):
        """The path Core binds a body element to (``_core_control_path``): its ``bind``'s bind's nodeset, else a
        repeat's ``nodeset`` or any other element's ``ref``; None where it names none, or names a bind id no bind
        with a nodeset holds."""
        found = _core_control_path(control)
        if found is None:
            return None
        attribute, path = found
        if attribute == "bind":
            bind = self.binds_by_id.get(path)
            path = bind.get("nodeset") if bind is not None else None
        return path.strip() if path else None

    def control_bind(self, control):
        return self.bind(self.control_path(control))

    def question_controls(self, path):
        """The body controls (not labels, hints or items) that name a path."""
        return [
            control for control in self.controls.get((path or "").strip(), []) if _local(control) in QUESTION_CONTROLS
        ]

    @cached_property
    def repeat_paths(self):
        """Each path a repeat stands for, as Vellum's ``isInRepeat`` sees one: a body ``<repeat>``'s nodeset,
        and each model iteration's container (an element with ``vellum:role="Repeat"``)."""
        found = set()
        body = self.root.find(f"{{{XHTML}}}body")
        for repeat in body.iter(f"{{{XFORMS}}}repeat") if body is not None else ():
            if repeat.get("nodeset"):
                found.add(repeat.get("nodeset").strip())
        for container in self.model_repeats:
            found.add(self.paths[container])
        return frozenset(found)

    def in_repeat(self, path):
        return any(path == repeat or path.startswith(f"{repeat}/") for repeat in self.repeat_paths)

    @cached_property
    def model_repeats(self):
        """Each model iteration's container in the main instance (``modeliteration.js``)."""
        return tuple(element for element in self.paths if element.get(f"{{{VELLUM}}}role") == "Repeat")

    @cached_property
    def save_to_case(self):
        """Each SaveToCase node of the main instance (``saveToCase.js``)."""
        return tuple(element for element in self.paths if element.get(f"{{{VELLUM}}}role") == "SaveToCase")

    def holder(self, element):
        """The SaveToCase node, HQ case block or HQ meta block an element of the main instance sits in, as
        ``("save-to-case" | "case-block" | "meta", that element)``, or None."""
        node = element
        while node is not None and node is not self.data_root:
            if node.get(f"{{{VELLUM}}}role") == "SaveToCase":
                return "save-to-case", node
            node = node.getparent()
        node = element
        while node is not None and node is not self.data_root:
            if node.tag == f"{{{CASE}}}case":
                return "case-block", node
            if node.tag == f"{{{OPENROSA}}}meta" and node.getparent() is self.data_root:
                return "meta", node
            node = node.getparent()
        return None

    @cached_property
    def intents(self):
        """The head's ``<odkx:intent>`` elements by id."""
        found = {}
        for intent in self.head.iter(f"{{{OPENDATAKIT}}}intent") if self.head is not None else ():
            found.setdefault(intent.get("id"), intent)
        return found

    def parsed(self, text):
        """Core's parse of an expression's text, as the observation read it, or None where it holds none."""
        if self.readings is None or text is None:
            return None
        return self.readings.expressions.get(text)

    @cached_property
    def body(self):
        return self.root.find(f"{{{XHTML}}}body")

    @cached_property
    def body_elements(self):
        """Every element under the body."""
        body = self.body
        return (
            frozenset(element for element in body.iter() if isinstance(element.tag, str))
            if body is not None
            else frozenset()
        )

    @cached_property
    def vellum_nodes(self):
        """Each main-instance element Vellum's parser makes a question of, with the data-node role it reads there
        (None for a node it reads no role of, a ``DataBindOnly`` mug until a control names it): every child of the
        data root, and the children each one's ``parseDataNode`` hands on, which a node with a role it supports
        (``DATA_ROLES``) never does but a model iteration, which hands on its ``item``'s (``parser.js::parseDataTree``,
        ``parseDataElement``)."""
        found = {}

        def walk(element):
            role = element.get(f"{{{VELLUM}}}role")
            role = role if role in DATA_ROLES else None
            found[element] = role
            if role is None:
                children = _children(element)
            elif role == "Repeat":
                children = [child for item in _children(element) if _local(item) == "item" for child in _children(item)]
            else:
                children = []
            for child in children:
                walk(child)

        for child in _children(self.data_root) if self.data_root is not None else ():
            walk(child)
        return found

    @cached_property
    def named_instance_elements(self):
        """Every element whose DOM name is ``instance``, where Vellum's parser looks for instances
        (``parser.js::_getInstances``: ``xml.find("instance")``)."""
        return tuple(
            element
            for element in self.root.iter()
            if isinstance(element.tag, str) and element.prefix is None and _local(element) == "instance"
        )

    @cached_property
    def declared_instances(self):
        """Each ``(id, src)`` the form declares, in order."""
        return (
            tuple(
                (element.get("id"), element.get("src"))
                for element in self.model
                if element.tag == f"{{{XFORMS}}}instance" and element.get("id") and element.get("src")
            )
            if self.model is not None
            else ()
        )

    @cached_property
    def counted_repeats(self):
        """Each body ``<repeat>`` with a ``jr:count``: ``(its nodeset, its count)``."""
        repeats = self.body.iter(f"{{{XFORMS}}}repeat") if self.body is not None else ()
        return tuple(
            (repeat.get("nodeset").strip(), repeat.get(f"{{{JAVAROSA}}}count"))
            for repeat in repeats
            if repeat.get("nodeset") and (repeat.get(f"{{{JAVAROSA}}}count") or "").strip()
        )

    @cached_property
    def translations(self):
        """The itext translations, in order."""
        itext = self.model.find(f"{{{XFORMS}}}itext") if self.model is not None else None
        return tuple(child for child in _children(itext) if _local(child) == "translation") if itext is not None else ()

    @cached_property
    def default_translation(self):
        """The translation Core reads as the default: the one marked ``default``, else the first."""
        marked = [translation for translation in self.translations if translation.get("default") is not None]
        return (marked or list(self.translations) or [None])[0]

    @cached_property
    def itext_ids(self):
        return frozenset(
            text.get("id")
            for translation in self.translations
            for text in _children(translation)
            if _local(text) == "text" and text.get("id")
        )

    @cached_property
    def question_references(self):
        """Each attribute value by which a question names its itext as Vellum reads it, with what the text is:
        its controls' ``label``, ``hint``, ``help`` and ``alert``, the labels of a group or repeat
        (``container-label``), the choices' labels (``choice``), its repeat captions (``caption``;
        ``javaRosa/plugin.js::populateControlMug``, ``parseRepeatItexts``), and its binds' validation messages
        (``message``, ``getITextID``), in document order."""
        found = []
        for element in self.body.iter() if self.body is not None else ():
            if not isinstance(element.tag, str):
                continue
            parent = element.getparent()
            local = _local(element)
            parent_kind = _local(parent)
            if local in ("label", "hint", "help", "alert") and parent_kind in QUESTION_CONTROLS | {"item"}:
                kind = local
                if local == "label":
                    if parent_kind == "item":
                        kind = "choice"
                    elif parent_kind in {"group", "repeat"}:
                        kind = "container-label"
                found.append((element.get("ref"), kind))
            elif element.tag in (f"{{{JAVAROSA}}}addCaption", f"{{{JAVAROSA}}}addEmptyCaption"):
                found.append((element.get("ref"), "caption"))
        for binds in self.binds.values():
            found += [(bind.get(f"{{{JAVAROSA}}}constraintMsg"), "message") for bind in binds]
        return tuple((value, kind) for value, kind in found if value is not None)

    @cached_property
    def literal_itext_roles(self):
        """The native text roles that a direct literal reference identifies in the XForm source."""
        from proof.checks.xpath_tree import tree

        roles = {}

        def name(reference, role):
            if not reference:
                return
            parsed = tree(reference)
            if parsed is None or parsed[:2] != ("call", "jr:itext") or len(parsed[2]) != 1:
                return
            argument, = parsed[2]
            if argument[0] == "str":
                roles.setdefault(argument[1], set()).add(role)

        controls = {f"{{{XFORMS}}}{tag}" for tag in QUESTION_CONTROLS}
        containers = {f"{{{XFORMS}}}group", f"{{{XFORMS}}}repeat"}
        label = f"{{{XFORMS}}}label"
        other_texts = {f"{{{XFORMS}}}{tag}" for tag in ("hint", "help", "alert")}
        captions = {f"{{{JAVAROSA}}}{tag}" for tag in (
            "addCaption", "addEmptyCaption", "chooseCaption", "delCaption", "doneCaption",
        )}
        for element in self.body.iter() if self.body is not None else ():
            parent = element.getparent()
            if parent is None:
                continue
            if element.tag == label and parent.tag in controls:
                name(element.get("ref"), "container" if parent.tag in containers else "question")
            elif element.tag in other_texts and parent.tag in controls:
                name(element.get("ref"), "other")
            elif (
                element.tag == label
                and parent.tag in {f"{{{XFORMS}}}item", f"{{{XFORMS}}}itemset"}
                and parent.getparent() is not None
                and parent.getparent().tag in {f"{{{XFORMS}}}select", f"{{{XFORMS}}}select1"}
            ):
                name(element.get("ref"), "other")
            elif element.tag in captions and parent.tag == f"{{{XFORMS}}}repeat":
                name(element.get("ref"), "caption")
        for binds in self.binds.values():
            for bind in binds:
                name(bind.get(f"{{{JAVAROSA}}}constraintMsg"), "other")
        return roles

    @cached_property
    def question_text_owners(self):
        """The text IDs named by the form's question references, retaining the kind of each owner.

        The same XPath grammar as the observer reads the owning references directly from the form.
        These classes can therefore judge the authored variants before device observations exist.
        """
        kinds = {}
        for reference, kind in self.question_references:
            if (text_id := _question_text_id(reference)) is not None:
                kinds.setdefault(text_id, set()).add(kind)
        return kinds

    def tree(self, text):
        """HQ's XPath grammar's structure of an expression (the observation's ``trees``), or None where the records
        hold none."""
        if self.readings is None or text is None:
            return None
        return self.readings.trees.get(text)

    @cached_property
    def protected_constraint_messages(self):
        """The protected messages whose expression, itext group and technical question own one another.

        Read the exported structure, not Nova's emitter. Core registers arbitrary nonempty form names
        (``XFormParser.parseTextHandle``), evaluates a constraint's message (``Constraint``), and appends
        the requested output form to an itext id (``FormDef.initEvalContext``). Vellum retains arbitrary
        forms and raw constraint messages, but keeps a group only through a question's direct itext
        reference (``javaRosa/plugin.js::{loadXML,populateControlMug,contributeToModelXML}``). The empty,
        irrelevant, readonly sibling input supplies that reference. Its identity form prevents HQ's
        ``XForm.normalize_itext`` from merging equal groups while rewriting only their base references.

        This is a finite structural class, never an exemption for a name prefix. Piece ordinals need
        not be contiguous; language values can be empty; the composition's typed expressions can use
        any XPath Core accepts. Their function and grammar uses are judged separately by the manifest.
        """
        if self.readings is None:
            return {}
        found = {}
        for binds in self.binds.values():
            for bind in binds:
                message = bind.get(f"{{{JAVAROSA}}}constraintMsg")
                parsed, tree = self.parsed(message), self.tree(message)
                source = self.node(bind.get("nodeset"))
                controls = self.question_controls(bind.get("nodeset"))
                if (
                    parsed is None
                    or "error" in parsed
                    or tree is None
                    or not bind.get("constraint")
                    or source is None
                    or isinstance(source, tuple)
                    or len(controls) != 1
                    or self.bind(bind.get("nodeset")) is not bind
                ):
                    continue
                # The outer media choice must name exactly the same base in its test and true branch.
                if tree[:2] != ["call", "if"] or len(tree[2]) != 3:
                    continue
                condition, media, composition = tree[2]
                base = _exact_itext_id(media)
                if base is None or condition != [
                    "binary",
                    "=",
                    ["call", "jr:itext", [["text", f"{base};__nova_mode"]]],
                    ["text", "media"],
                ]:
                    continue
                values = _protected_message_values(self, base)
                if values is None:
                    continue
                forms, elements = values
                runtime_ids = {base, f"{base};__nova_mode", f"{base};__nova_locale"} | {
                    f"{base};{name}" for name in forms if name.startswith("__nova_piece_") and ";" not in name
                }
                if any(
                    len(arguments) != 1 or arguments[0][0] != "text" or arguments[0][1] not in runtime_ids
                    for arguments in _calls(composition, "jr:itext")
                ):
                    continue
                for path, node in self.nodes.items():
                    if (
                        isinstance(node, tuple)
                        or node.getparent() is not source.getparent()
                        or not _constraint_carrier_name(_local(node), _local(source))
                        or node.attrib
                        or _children(node)
                        or (node.text or "").strip()
                    ):
                        continue
                    carrier = self.bind(path)
                    inputs = self.question_controls(path)
                    if (
                        carrier is None
                        or len(self.binds[path]) != 1
                        or dict(carrier.attrib)
                        != {"nodeset": path, "type": "xsd:string", "relevant": "false()", "readonly": "true()"}
                        or len(inputs) != 1
                        or inputs[0].tag != f"{{{XFORMS}}}input"
                        or dict(inputs[0].attrib) != {"ref": path}
                        or (inputs[0].text or "").strip()
                        or inputs[0].getparent() is not controls[0].getparent()
                    ):
                        continue
                    children = _children(inputs[0])
                    if len(children) != 1 or children[0].tag != f"{{{XFORMS}}}label":
                        continue
                    label = children[0]
                    label_ref = label.get("ref")
                    label_parse = self.parsed(label_ref)
                    if (
                        set(label.attrib) != {"ref"}
                        or _children(label)
                        or (label.text or "").strip()
                        or (label.tail or "").strip()
                        or label_parse is None
                        or "error" in label_parse
                        or _exact_itext_id(self.tree(label_ref)) != base
                    ):
                        continue
                    found[bind] = (carrier, elements)
                    break
        return found

    @cached_property
    def itext_references(self):
        """``(kinds, unplaced)``: each itext id a question reference names (``question_references``), with what
        the text is there, and whether a reference holds no structure in the records. A reference names the id
        Vellum's ``getITextID`` reads in it (``javaRosa/plugin.js``: an expression that is a ``jr:itext`` call
        names its first argument's value, ``_itext_id``; any other names none), read over the reference's
        structure as HQ's XPath grammar reads it (the observation's ``trees``, which hold every expression Core's
        parse reads a ``jr:itext`` call in); one Core's parse reads no such call in names none."""
        kinds, unplaced = {}, False
        for value, kind in self.question_references:
            parsed = self.parsed(value)
            if parsed is None:
                unplaced = unplaced or bool(value.strip())
                continue
            if "error" in parsed or "jr:itext" not in parsed["functions"]:
                continue
            tree = self.tree(value)
            if tree is None:
                unplaced = True
                continue
            text_id = _itext_id(tree)
            if text_id is not None:
                kinds.setdefault(text_id, set()).add("label" if kind == "container-label" else kind)
        return {text_id: frozenset(held) for text_id, held in kinds.items()}, unplaced

    @cached_property
    def question_itext(self):
        """``(ids, unplaced)``: the itext ids a question reference names, and whether a reference holds no
        structure in the records (``itext_references``)."""
        kinds, unplaced = self.itext_references
        return frozenset(kinds), unplaced

    def itext_blank(self, text_id):
        """Whether no value of a text holds content in any language (Vellum's ``isEmpty``)."""
        for translation in self.translations:
            for text in _children(translation):
                if _local(text) == "text" and text.get("id") == text_id:
                    if any(value.text or _children(value) for value in _children(text) if _local(value) == "value"):
                        return False
        return True

    @cached_property
    def itext_reads(self):
        """``(ids, unplaced)``: the itext ids every other expression reads (an attribute value Core's parse reads a
        ``jr:itext`` call in, a question's reference aside), each such call's string argument over the
        expression's structure as HQ's XPath grammar reads it, and whether one holds no structure in the records or
        calls ``jr:itext`` on a value only the run time knows; None where the form holds no readings."""
        if self.readings is None:
            return None
        questions = {value for value, _ in self.question_references}
        ids, unplaced = set(), False
        for element in self.root.iter():
            if not isinstance(element.tag, str):
                continue
            for value in element.attrib.values():
                if value in questions or not value.strip():
                    continue
                parsed = self.parsed(value)
                if parsed is None:
                    unplaced = True
                    continue
                if "error" in parsed or "jr:itext" not in parsed["functions"]:
                    continue
                tree = self.tree(value)
                if tree is None:
                    unplaced = True
                    continue
                for arguments in _calls(tree, "jr:itext"):
                    if arguments and arguments[0][0] == "text":
                        ids.add(arguments[0][1])
                    else:
                        unplaced = True
        return frozenset(ids), unplaced

    @cached_property
    def vellum_hashtags(self):
        """What Vellum's parser reads of the form's hashtags (``parser.js::initHashtags``, ``form.js``): ``(map,
        prefixes)``, the head's ``vellum:hashtags`` (a hashtag to the XPath it stands for, or null) and its
        ``vellum:hashtagTransforms`` prefixes (a hashtag prefix to the XPath its last segment is appended to)."""
        found = []
        for name in ("hashtags", "hashtagTransforms"):
            element = self.head.find(f"{{{VELLUM}}}{name}") if self.head is not None else None
            try:
                value = json.loads((element.text or "").strip()) if element is not None else {}
            except ValueError:
                value = {}
            found.append(value if isinstance(value, dict) else {})
        prefixes = found[1].get("prefixes")
        return found[0], prefixes if isinstance(prefixes, dict) else {}

    @cached_property
    def mug_hashtags(self):
        """The path each question's hashtag stands for (``form.js::_fixMugState``: ``#form/<its path below the
        data root>``, and ``#form`` for the data root), by the hashtag."""
        found = {"#form": f"/{_local(self.data_root)}"} if self.data_root is not None else {}
        root = f"/{_local(self.data_root)}" if self.data_root is not None else ""
        for element in self.vellum_nodes:
            path = _path_of(self, element)
            found.setdefault(f"#form{path[len(root) :]}", path)
        return found


# The data-node roles Vellum's parser reads in Nova's configurations (``parser.js::parseDataElement`` reads
# ``vellum:role`` only where the role's mug type ``supportsDataNodeRole``, and a mug type exists only where HQ loads
# its plugin, ``views/formdesigner.py::_get_vellum_plugins``): a model iteration's Repeat (``modeliteration.js``,
# always loaded), SaveToCase (``saveToCase.js``, under the VELLUM_SAVE_TO_CASE privilege, which a configuration
# grants where the form holds a SaveToCase block, ``proof.checks.configurations``) and the Connect blocks
# (``commcareConnect.js``, under the COMMCARE_CONNECT flag of the configurations that export them). The CommTrack
# transactions (``commtrack.js``: Balance, Transfer, Dispense, Receive, with the ledger blocks its
# ``parseDataElement`` gives a role to) load only under COMMTRACK, which no configuration turns on
# (``proof/corpus/configurations.ts::documentConfigurations``: no document's publish needs it, and its gate entry,
# ``toggle/COMMTRACK``, is retiring, not target-owned), so their roles are read as no role. Each hands its
# parser none of its children (``parseDataNode``) but a model iteration, which hands on its ``item``'s.
DATA_ROLES = frozenset(
    {
        "SaveToCase",
        "Repeat",
        "ConnectLearnModule",
        "ConnectAssessment",
        "ConnectDeliverUnit",
        "ConnectTask",
        "ConnectWorkAreaUpdate",
    }
)


@cache
def _question_text_id(reference):
    tree = expression_tree(reference)
    return _itext_id(tree) if tree is not None else None


def _itext_id(tree):
    """The text id Vellum's ``getITextID`` reads in an expression (``javaRosa/plugin.js``: an expression that is a
    ``jr:itext`` call names its first argument's value), from its structure: the call's first argument where that
    is a string, else None (it names none)."""
    if tree[0] == "call" and tree[1] == "jr:itext" and tree[2] and tree[2][0][0] == "text":
        return tree[2][0][1]
    return None


def _exact_itext_id(tree):
    """A direct one-string-argument itext call, from HQ's recorded XPath structure."""
    if tree is not None and tree[:2] == ["call", "jr:itext"] and len(tree[2]) == 1 and tree[2][0][0] == "text":
        return tree[2][0][1]
    return None


def _constraint_carrier_name(name, source):
    """The generated sibling's stem, with an optional canonical positive collision suffix."""
    stem = f"nova_constraint_message_{source}"
    suffix = name.removeprefix(f"{stem}_")
    return name == stem or (
        name.startswith(f"{stem}_") and suffix.isascii() and suffix.isdecimal() and not suffix.startswith("0")
    )


def _protected_message_values(form, base):
    """All translations' finite helper forms and payloads, or None for a group outside this class.

    A message holds its four media modes (``__nova_mode;image``, ``;audio``, ``;video``, ``;video-inline``) all
    or none, the same in every translation: Nova writes none, since a validation message carries no media
    (defect 16), and a retained control keeps the four it was emitted with."""
    media_modes = {f"__nova_mode;{media}": "media" for media in ("image", "audio", "video", "video-inline")}
    modes = {"__nova_mode": "plain", "__nova_mode;markdown": "plain"} | media_modes
    always = {"__nova_mode", "__nova_mode;markdown", "__nova_identity", "__nova_locale", "__nova_locale;markdown"}
    allowed = {None, "markdown", "image", "audio", "video", "video-inline"}
    held, elements = None, set()
    if not form.translations:
        return None
    for translation in form.translations:
        texts = [text for text in _children(translation) if _local(text) == "text" and text.get("id") == base]
        if len(texts) != 1 or translation.get("lang") is None:
            return None
        values = {}
        for value in _children(texts[0]):
            name = value.get("form")
            if _local(value) != "value" or name in values:
                return None
            values[name] = value
        # The message's own markdown copy is optional: Nova writes none, and a retained control holds the one it
        # was emitted with.
        if None not in values:
            return None
        internal = set(values) - allowed
        held_media = internal & set(media_modes)
        if held_media and held_media != set(media_modes):
            return None
        required = always | held_media
        pieces = set()
        for name in internal - required:
            ordinal = name.removesuffix(";markdown").removeprefix("__nova_piece_")
            if not (
                name.startswith("__nova_piece_")
                and ordinal.isascii()
                and ordinal.isdecimal()
                and (ordinal == "0" or not ordinal.startswith("0"))
                and name in (f"__nova_piece_{ordinal}", f"__nova_piece_{ordinal};markdown")
            ):
                return None
            pieces.add(f"__nova_piece_{ordinal}")
        expected = required | pieces | {f"{piece};markdown" for piece in pieces}
        if internal != expected or (held is not None and internal != held):
            return None
        held = internal
        payloads = modes | {
            "__nova_identity": base,
            "__nova_locale": translation.get("lang"),
            "__nova_locale;markdown": translation.get("lang"),
        }
        for name in internal:
            value = values[name]
            if _children(value) or set(value.attrib) != {"form"}:
                return None
            content = value.text or ""
            if name in payloads:
                if content != payloads[name]:
                    return None
            else:
                try:
                    payload = json.loads(content)
                except ValueError:
                    return None
                if not content.isascii() or not isinstance(payload, dict) or set(payload) != {"v"}:
                    return None
                if not isinstance(payload["v"], str):
                    return None
                plain = name.removesuffix(";markdown")
                if content != (values[plain].text or "") or f"{plain};markdown" not in values:
                    return None
            elements.add(value)
    return held, frozenset(elements)


def protected_constraint_form(use):
    """A dynamically named itext form owned by a fully classified protected message graph."""
    form, value = _itext_value(use)
    return (
        value is not None
        and form.readings is not None
        and any(value in elements for _, elements in form.protected_constraint_messages.values())
    )


def _calls(tree, name):
    """The arguments of each call to ``name`` an expression's structure holds, at any depth."""
    kind = tree[0]
    if kind == "call":
        if tree[1] == name:
            yield tree[2]
        for argument in tree[2]:
            yield from _calls(argument, name)
    elif kind == "binary":
        yield from _calls(tree[2], name)
        yield from _calls(tree[3], name)
    elif kind == "negative":
        yield from _calls(tree[1], name)
    elif kind == "path":
        for predicate in tree[3]:
            yield from _calls(predicate, name)


def _paths(tree):
    """Each location path an expression's structure holds, at any depth (its predicates' and arguments' too)."""
    kind = tree[0]
    if kind == "path":
        yield tree
        for predicate in tree[3]:
            yield from _paths(predicate)
    elif kind == "binary":
        yield from _paths(tree[2])
        yield from _paths(tree[3])
    elif kind == "negative":
        yield from _paths(tree[1])
    elif kind == "call":
        for argument in tree[2]:
            yield from _paths(argument)


def _shape(tree):
    """An expression's structure without the text eulxml serializes each path as, so two spellings of one
    expression (white space, a hashtag Vellum resolves) compare alike."""
    kind = tree[0]
    if kind == "path":
        return ("path", tree[1], tuple(_shape(predicate) for predicate in tree[3]), tuple(map(tuple, tree[4])))
    if kind == "binary":
        return ("binary", tree[1], _shape(tree[2]), _shape(tree[3]))
    if kind == "negative":
        return ("negative", _shape(tree[1]))
    if kind == "call":
        return ("call", tree[1], tuple(_shape(argument) for argument in tree[2]))
    return tuple(tree)


def _declared_instances(root):
    """Each ``(id, src)`` a document's ``<instance>`` elements declare with both, in order."""
    return tuple(
        (element.get("id"), element.get("src"))
        for element in root.iter()
        if isinstance(element.tag, str)
        and etree.QName(element).localname == "instance"
        and element.get("id") is not None
        and element.get("src") is not None
    )


def instance_scheme(instance_id):
    """The scheme HQ's build reads in an instance id (``suite_xml/post_process/instances.py::get_instance_factory``).

    The id's part before its first ``:``, or the whole id; an id holding
    ``selected_cases`` without a ``:`` is that scheme.
    """
    if ":" in instance_id:
        return instance_id.split(":", 1)[0]
    return "selected_cases" if "selected_cases" in instance_id else instance_id


def preset_source(manifest, instance_id):
    """The source HQ's build declares an app JSON slot's read of ``instance_id`` under in the suite it writes: the
    source of the preset instance its scheme's factory gives that id (``instances.py::preset_instances``, recorded
    as the scheme item's ``preset``), or None where no preset of that id is the scheme's."""
    item = manifest.item(f"instance-scheme:{instance_scheme(instance_id)}") or {}
    preset = item.get("preset")
    if isinstance(preset, dict) and preset.get("id") == instance_id:
        return preset.get("src")
    return None


def instance_source(manifest, src):
    """The branch of ``CommCareInstanceInitializer.generateRoot`` an instance's ``src`` reaches.

    The surface records each branch with its place in the dispatch order and
    its test (``contains`` or ``startsWith`` its token); the first branch whose
    test holds is the instance's source, and none is ``(none)``.
    """
    branches = []
    for token in manifest.family("instance-source"):
        item = manifest.item(f"instance-source:{token}")
        if item.get("match") is None:
            continue
        branches.append((item["order"], token, item["match"]))
    for _, token, match in sorted(branches):
        if match == "contains" and token in src:
            return f"instance-source:{token}"
        if match == "startsWith" and src.startswith(token):
            return f"instance-source:{token}"
        if match not in ("contains", "startsWith"):
            raise InstanceSourceUnknown(
                f"The surface records the instance source {token!r} as matched by {match!r}, which the manifest"
                " check does not know how to apply; teach proof/checks/manifest_value_classes.py::instance_source"
                " that rule."
            )
    return "instance-source:(none)"


class InstanceSourceUnknown(ValueError):
    """The surface records an instance source matched by a rule the check cannot apply."""


# The body elements a question is (XFormParser's control handlers, with the groups and repeats Vellum makes
# questions of).
QUESTION_CONTROLS = frozenset({"input", "secret", "select", "select1", "trigger", "upload", "range", "group", "repeat"})


class Runtime:
    """A suite or a profile as the value classes read it."""

    kind = "runtime"

    def __init__(self, root, artifact):
        self.root = root
        self.artifact = artifact
        self.readings = None
        self.case_types = None  # the document's declared types, or the optional metadata a control retained

    @cached_property
    def declared_instances(self):
        """Each ``(id, src)`` the document declares, in order."""
        return _declared_instances(self.root)

    def parsed(self, text):
        """Core's parse of an expression's text, as the observation read it, or None where it holds none."""
        if self.readings is None or text is None:
            return None
        return self.readings.expressions.get(text)

    def tree(self, text):
        """HQ's XPath grammar's structure of an expression (the observation's ``trees``), or None where the records
        hold none."""
        if self.readings is None or text is None:
            return None
        return self.readings.trees.get(text)


class App:
    """An app JSON as the value classes read it: the document, each form's XForm (``Form``) and the
    configurations Nova's publishes sent it under (``proof.checks.corpus.Configuration``; None where the reading
    was given none), which a class that turns on a project-space flag reads."""

    kind = "app"

    def __init__(self, doc, artifact, configurations=None, authored=False, read=False, *, legacy_lookup=False):
        self.doc = doc
        self.artifact = artifact
        self.legacy_lookup = legacy_lookup
        self.configurations = None if configurations is None else tuple(configurations)
        # The app HQ made, on a document made in CommCare HQ: its multimedia map names the files HQ holds for it
        # (``Readings.authored_media``), never those of Nova's local archive.
        self.authored = authored
        # The app HQ made of a corpus document: the corpus holds a base only where Nova's reader reads it
        # (``proof/corpus/hqAuthored.ts``, ``expected.json``'s ``reads``), so a use only that reader settles is one
        # it held. A variant's app, which parity reads, may be refused, and is not.
        self.read = read
        self.forms = {}  # a form's unique_id -> Form
        self.readings = None
        self.address_options = {}  # query.js option dictionaries observed for individual Search prompt paths
        self.lookup_fields = ()  # each verified project space's table tags and field names
        self.case_types = None  # the document's declared types, or the optional metadata a control retained

    @cached_property
    def advanced_restored_details(self):
        """Details HQ attaches to Advanced selections over casedb, even for a list that normally runs a query."""
        return _advanced_restored_details(self)

    @cached_property
    def records_tab_columns(self):
        """A Details tab with its own rows changes the context of just its span (Detail.get_tab_spans)."""
        fields = set()
        for menu in self.modules:
            detail = (menu.get("case_details") or {}).get("long")
            tabs = _tabs(detail)
            if not any(tab.get("has_nodeset") for tab in tabs):
                continue
            columns = _columns(detail)
            starts = {tab["starting_index"]: tab.get("has_nodeset") for tab in tabs
                      if type(tab.get("starting_index")) is int and 0 <= tab["starting_index"] < len(columns)}
            if len(starts) != len(tabs) or 0 not in starts:
                # No reliable partition. Leave the detail undecided.
                fields.update(map(id, columns))
                continue
            records = False
            for index, column in enumerate(columns):
                records = starts.get(index, records)
                if records:
                    fields.add(id(column))
        return fields

    @cached_property
    def named_tile_fields(self):
        """The fields a named Results tile displays or orders by, indexed once per physical detail."""
        details = {}
        for menu in self.modules:
            detail = (menu.get("case_details") or {}).get("short") or {}
            if detail.get("case_tile_template") == "icon_text_grid":
                details[id(detail)] = _named_tile_fields(detail)
        return details

    @cached_property
    def borrowed_tiles(self):
        """A different selecting menu can have a query with the same wire name and unrelated answers."""
        borrowed = set()
        for menu in self.modules:
            source, _ = _tile_sources(self, menu)
            if source and source is not menu and source.get("case_type") == menu.get("case_type"):
                borrowed.add(id(source))
        return borrowed

    @cached_property
    def expanded_without_search(self):
        """Only the selecting Basic menu's own inline query is available above its forms."""
        owners = set()
        for menu in self.modules:
            _, expanded = _tile_sources(self, menu)
            if expanded and (
                menu is not expanded or menu.get("doc_type") == "AdvancedModule" or not _inline_search(menu)
            ):
                owners.add(id(expanded))
        return owners

    @cached_property
    def detail_sources(self):
        """Each named detail's common external instance sources across all built entries and suites."""
        suites = _app_suites(self)
        if not suites:
            return None
        scopes = {}
        detail_attributes = ("detail-select", "detail-confirm", "detail-inline", "detail-persistent")
        for suite in suites:
            known = {detail.get("id") for detail in suite.root.findall("detail")}
            for entry in suite.root:
                if entry.tag not in ("entry", "remote-request"):
                    continue
                reached = {
                    datum.get(attr) for datum in entry.iterfind("./session/*")
                    if datum.tag in ("datum", "instance-datum") for attr in detail_attributes
                } & known
                declared = {}
                for instance in entry.findall("instance"):
                    name = instance.get("id")
                    declared[name] = None if name in declared else instance.get("src")
                sources = {(name, src) for name, src in declared.items() if name and src}
                for name in reached:
                    if name in scopes:
                        scopes[name].intersection_update(sources)
                    else:
                        scopes[name] = sources.copy()
        return {name: dict(values) for name, values in scopes.items()}

    @cached_property
    def modules(self):
        return [module for module in self.doc.get("modules") or [] if isinstance(module, dict)]

    @cached_property
    def modules_by_id(self):
        return {module.get("unique_id"): module for module in self.modules if module.get("unique_id")}

    @cached_property
    def form_modules(self):
        """Each form's module, by the form object's identity."""
        return {id(form): module for module in self.modules for form in _forms(module)}

    @cached_property
    def forms_by_id(self):
        return {form.get("unique_id"): form for module in self.modules for form in _forms(module)}

    def module_of(self, form):
        return self.form_modules.get(id(form))

    def xform(self, form):
        """The parsed XForm of a form, or None."""
        return self.forms.get((form or {}).get("unique_id"))

    def root(self, module):
        """The module a module sits under (``root_module_id``), or None."""
        return self.modules_by_id.get(module.get("root_module_id")) if module.get("root_module_id") else None

    def parsed(self, text):
        if self.readings is None or text is None:
            return None
        return self.readings.expressions.get(text)

    def tree(self, text):
        """HQ's XPath grammar's structure of an expression (the observation's ``trees``), or None where the records
        hold none."""
        if self.readings is None or text is None:
            return None
        return self.readings.trees.get(text)

    @cached_property
    def endpoint_ids(self):
        return _gather_endpoint_ids(self)


def _forms(module):
    return [form for form in module.get("forms") or [] if isinstance(form, dict)]


# Readers ----------------------------------------------------------------------


def _xml(use, kind=None):
    at = use.at
    if not isinstance(at, XmlAt) or (kind is not None and at.document.kind != kind):
        return None
    return at


def _form_element(use):
    """The XForm element a use sits on, with its form, or (None, None)."""
    at = _xml(use, "xform")
    return (at.document, at.element) if at is not None else (None, None)


def _type_bind(use):
    """The bind a ``jr-type`` use sits on (its ``type``), with its form, or (None, None)."""
    form, element = _form_element(use)
    if form is None or _local(element) != "bind" or element.get("type") is None:
        return None, None
    return form, element


def _data_type(text):
    """A bind type as Core reads it (``XFormParser.getDataType``: the part after the first ``:``)."""
    return text.split(":", 1)[1] if ":" in text else text


def _core_datatypes(manifest, type_text):
    """The datatype Core gives a bind type, as the surface records ``XFormParser.typeMappings`` (``jr-type``);
    a type it maps nowhere is ``DATATYPE_UNSUPPORTED`` (``getDataType``)."""
    item = manifest.item(f"jr-type:{_data_type(type_text)}") or {}
    return tuple(item.get("datatypes") or ("DATATYPE_UNSUPPORTED",))


# Vellum's input mugs by the type its parser reads (``parser.js::buildControlNodeAdaptorMap``'s
# ``inputAdaptors``: the type with its first ``xsd:`` removed, lowercased), with the type each writes back
# (``mugs/types/*.js`` ``dataType``; ``intentManager.js`` for the callout).
VELLUM_INPUT_TYPES = {
    "string": "xsd:string",
    "long": "xsd:long",
    "int": "xsd:int",
    "double": "xsd:double",
    "date": "xsd:date",
    "datetime": "xsd:dateTime",
    "time": "xsd:time",
    "geopoint": "geopoint",
    "barcode": "barcode",
    "intent": "intent",
}


def _vellum_type(type_text):
    """A bind type as Vellum's input adaptor reads it (``type.replace('xsd:', '').toLowerCase()``)."""
    return type_text.replace("xsd:", "", 1).lower()


def _question_control(use):
    """The question control a use names: the element itself (a ``jr-control`` use), or the control HQ's
    question reader found at the use's path (a ``mug`` use), with its form; (None, None) otherwise."""
    form, element = _form_element(use)
    if form is None:
        return None, None
    if _local(element) in QUESTION_CONTROLS and element.getparent() is not None:
        return form, element
    return None, None


def _bind_controls(form, bind):
    return form.question_controls(bind.get("nodeset"))


def head_child(use, manifest):
    """``questions/other-h-head-children-…`` (head-child-dispatched-by-local-name): an element under an
    ``<h:head>`` child other than HQ's own head content, which Core dispatches by its local name all the same
    (``XFormParser.parseElement``'s ``topLevelHandlers``). HQ's own are the first ``<h:title>``, the first
    XForms ``<model>``, every ``<odkx:intent>`` and every element in Vellum's namespace (the INERT companion
    row, ``questions/h-head-children-other-than-hq-s-own-…``)."""
    form, element = _form_element(use)
    if form is None:
        return None
    head = form.head
    child = element
    while child is not None and child.getparent() is not head:
        child = child.getparent()
    if child is None:
        return False
    if child is form.model or child is head.find(f"{{{XHTML}}}title"):
        return False
    name = etree.QName(child)
    return not (name.namespace == VELLUM or (name.namespace == OPENDATAKIT and name.localname == "intent"))


def savetocase_leaf_type(use, manifest):
    """``questions/type-on-a-savetocase-property-leaf-…``: a bind ``type`` on a SaveToCase property leaf, a
    child of its case's ``create``, ``update`` or ``index`` (``saveToCase.js``, which drops it). The
    ``@date_modified`` Vellum types itself is no such leaf."""
    form, bind = _type_bind(use)
    if form is None:
        return None
    node = form.node(bind.get("nodeset"))
    if node is None:
        return None
    if isinstance(node, tuple):
        return False
    parent = node.getparent()
    case = parent.getparent() if parent is not None else None
    return bool(
        _local(parent) in ("create", "update", "index")
        and case is not None
        and case.tag == f"{{{CASE}}}case"
        and case.getparent() is not None
        and case.getparent().get(f"{{{VELLUM}}}role") == "SaveToCase"
    )


# Core's choice types (XFormParser.typeMappings: listItem, select1 as DATATYPE_CHOICE; listItems, select as
# DATATYPE_CHOICE_LIST) and its text.
CHOICE_OR_TEXT = frozenset({"DATATYPE_CHOICE", "DATATYPE_CHOICE_LIST", "DATATYPE_TEXT"})
NUMERIC = frozenset({"DATATYPE_INTEGER", "DATATYPE_LONG", "DATATYPE_DECIMAL"})


def non_choice_type_on_select(use, manifest):
    """``questions/a-select-whose-bind-type-is-neither-a-choice-type-nor-a-…``: a bind type on a select's node
    that Core reads as neither a choice type nor text (``XFormParser.typeMappings``); Vellum drops it."""
    form, bind = _type_bind(use)
    if form is None:
        return None
    if not any(_local(control) in SELECTS for control in _bind_controls(form, bind)):
        return False
    return not set(_core_datatypes(manifest, bind.get("type"))) & CHOICE_OR_TEXT


def numeric_type_on_secret(use, manifest):
    """``questions/secret-with-a-numeric-bind-type``: a ``<secret>``'s bind type Core reads as a number."""
    form, bind = _type_bind(use)
    if form is None:
        return None
    if not any(_local(control) == "secret" for control in _bind_controls(form, bind)):
        return False
    return bool(set(_core_datatypes(manifest, bind.get("type"))) & NUMERIC)


def _input_type_vellum_does_not_write(form, control, manifest):
    """Whether an ``<input>``'s bind type is one a Vellum save changes Core's reading of: a type Vellum's
    input adaptor does not know (it writes ``xsd:string``), or a spelling of one it knows that Core reads
    otherwise than the spelling Vellum writes (``xsd:Int``: Core's type names are case-sensitive)."""
    if control.get("readonly") == "true()":
        return False  # Vellum reads it as a label (readonly-input), before its type
    bind = form.control_bind(control)
    if bind is None or bind.get("type") is None:
        return False  # an untyped input is the untyped rows'
    raw = bind.get("type")
    written = VELLUM_INPUT_TYPES.get(_vellum_type(raw))
    if written is None:
        return True
    return _core_datatypes(manifest, raw) != _core_datatypes(manifest, written)


def type_vellum_does_not_write(use, manifest):
    """``questions/input-whose-bind-type-vellum-does-not-write-…``: an input whose bind type Vellum does not
    write (``parser.js::buildControlNodeAdaptorMap`` ``input``), read on the input (``jr-control:input``,
    ``mug:Text``) and on its bind's type (``jr-type``)."""
    form, element = _form_element(use)
    if form is None:
        return None
    if _local(element) == "bind":
        inputs = [control for control in _bind_controls(form, element) if _local(control) == "input"]
        return any(_input_type_vellum_does_not_write(form, control, manifest) for control in inputs)
    if _local(element) != "input":
        return False
    return _input_type_vellum_does_not_write(form, element, manifest)


def _untyped_numeric(local):
    def reader(use, manifest):
        form, control = _question_control(use)
        if form is None:
            return None
        if _local(control) != local:
            return False
        bind = form.control_bind(control)
        if bind is not None and bind.get("type") is not None:
            return False
        return (control.get("appearance") or "").lower() in ("numeric", "numbers")

    reader.__doc__ = (
        f"An ``<{local}>`` whose bind has no ``type``, with ``numeric`` or ``numbers``, ignoring case, as its"
        " whole appearance (Android's ``WidgetFactory.buildBasicWidget`` sends DATATYPE_NULL to its plain text"
        " widget, which ignores it)."
    )
    return reader


def long_input(use, manifest):
    """``questions/long-xsd-long``: an input Vellum reads as its Long (``inputAdaptors.long``), which it no
    longer lets anyone add; read on the input and on its bind's type."""
    form, element = _form_element(use)
    if form is None:
        return None
    if _local(element) == "bind":
        inputs = [control for control in _bind_controls(form, element) if _local(control) == "input"]
        return bool(inputs) and _vellum_type(element.get("type")) == "long"
    if _local(element) != "input" or element.get("readonly") == "true()":
        return False
    bind = form.control_bind(element)
    return bind is not None and bind.get("type") is not None and _vellum_type(bind.get("type")) == "long"


PRINT_ACTION = "org.commcare.dalvik.action.PRINT"


def _android_action_presence(use):
    """An input's appearance names its action. An intent-typed input using
    that name owns the definition; ordinary inputs may refer to that owner."""
    form, element = _form_element(use)
    if form is None:
        return None
    if element.tag != f"{{{XFORMS}}}input" or not (appearance := element.get("appearance", "")).startswith("intent:"):
        return "other"
    if appearance[len("intent:"):] not in form.intents:
        return "missing"
    if any(control.tag == f"{{{XFORMS}}}input" and control.get("appearance") == appearance
           and (bind := form.control_bind(control)) is not None and _vellum_type(bind.get("type") or "") == "intent"
           for controls in form.controls.values() for control in controls):
        return "owned"
    return "orphan"


def missing_android_action(use, _manifest):
    state = _android_action_presence(use)
    return None if state is None else state == "missing"


def orphan_android_action(use, _manifest):
    state = _android_action_presence(use)
    return None if state is None else state == "orphan"


def unreproducible_android_question(use, manifest):
    """Vellum takes the intent tagged with the question's node ID while Android
    takes the one named by its appearance. A named result has to resolve at
    every invoking input, including its concrete repeat row."""
    form, element = _form_element(use)
    if form is None:
        return None
    if element.tag == f"{{{OPENDATAKIT}}}intent":
        intent = element
        action_id = intent.get("id")
        invoking = None
    elif element.tag == f"{{{XFORMS}}}input" and (element.get("appearance") or "").startswith("intent:"):
        invoking = element
        action_id = element.get("appearance")[len("intent:"):]
        intent = form.intents.get(action_id)
    else:
        return False
    if intent is None:
        return False
    head = form.root.find(f"{{{XHTML}}}head")
    duplicates = head is not None and sum(
        el.get("id") == action_id for el in head.findall(f"{{{OPENDATAKIT}}}intent")
    ) > 1
    using = [control for controls in form.controls.values() for control in controls
             if control.tag == f"{{{XFORMS}}}input" and control.get("appearance") == f"intent:{action_id}"]
    owners = [control for control in using if (bind := form.control_bind(control)) is not None
              and _vellum_type(bind.get("type") or "") == "intent"]
    if not owners:
        return False  # An orphan tag has its own entry.
    owner = owners[0]
    owner_path = form.control_path(owner)
    if len(owners) != 1 or duplicates:
        return True
    if intent.get("appearance") == "quick" or intent.get("class") == PRINT_ACTION:
        return False
    if (owner_path or "").rsplit("/", 1)[-1] != action_id:
        return True
    if not intent.get("class") or set(intent.attrib) - {"id", "class"} or (intent.text or "").strip():
        return True
    if intent is not form.intents.get(action_id):
        return True
    for tag in ("extra", "response"):
        keys = [arg.get("key") for arg in _children(intent) if arg.tag == f"{{{XFORMS}}}{tag}"]
        if "__proto__" in keys or "hasOwnProperty" in keys[:-1]:
            return True
    for arg in _children(intent):
        if arg.tag not in {f"{{{XFORMS}}}extra", f"{{{XFORMS}}}response"} or not arg.get("key") or not arg.get("ref"):
            return True
        if set(arg.attrib) - {"key", "ref", f"{{{VELLUM}}}ref"} or _children(arg) or (arg.text or "").strip():
            return True
        if arg.tag == f"{{{XFORMS}}}response":
            ref = arg.get("ref")
            target = posixpath.normpath(posixpath.join(owner_path, ref))
            node = form.node(target)
            if node is None or isinstance(node, tuple) or _children(node):
                return True
            for source in ([invoking] if invoking is not None else [owner]):
                here = form.control_path(source)
                if here is None or posixpath.normpath(posixpath.join(here, ref)) != target:
                    return True
                if any(target.startswith(row + "/") and not here.startswith(row + "/") for row in form.repeat_paths):
                    return True
    return False


def held_android_app_payload(use, manifest):
    """The emitted intent definition and bind of a real, reachable callout question."""
    if use.key != "jr-type:intent" and not use.key.startswith("xform:intent"):
        return True  # The previously inventoried control, editor feature and parser keys.
    form, element = _form_element(use)
    if form is None:
        return None
    if use.key == "jr-type:intent":
        controls = [control for control in form.question_controls(element.get("nodeset"))
                    if control.tag == f"{{{XFORMS}}}input" and form.control_bind(control) is element]
        if len(controls) != 1:
            return False
        control, = controls
        appearance = control.get("appearance") or ""
        intent = form.intents.get(appearance.removeprefix("intent:")) if appearance.startswith("intent:") else None
    else:
        intent = element if element.tag == f"{{{OPENDATAKIT}}}intent" else element.getparent()
        if intent is None or intent.tag != f"{{{OPENDATAKIT}}}intent":
            return False
        control = None
    if intent is None or intent.getparent() is not form.head or form.intents.get(intent.get("id")) is not intent:
        return False
    if set(intent.attrib) != {"id", "class"} or intent.get("class") == PRINT_ACTION:
        return False
    appearance = f"intent:{intent.get('id')}"
    invoking = [candidate for controls in form.controls.values() for candidate in controls
                if candidate.tag == f"{{{XFORMS}}}input" and candidate.get("appearance") == appearance]
    owners = [candidate for candidate in invoking if (bind := form.control_bind(candidate)) is not None
              and _vellum_type(bind.get("type") or "") == "intent"]
    return (len(owners) == 1 and (control is None or owners[0] is control)
            and all(not unreproducible_android_question(replace(use, at=XmlAt(form, candidate)), manifest)
                    for candidate in invoking))


def print_callout(use, manifest):
    """``questions/print-callout-…``: an input Vellum reads as an Android callout (bind type ``intent``)
    whose ``<odkx:intent>`` (by the question's node name, ``intentManager.js::syncMugWithIntent``) has the
    print action's class, which Vellum turns into its Print question."""
    form, element = _form_element(use)
    if form is None:
        return None
    if element.tag != f"{{{XFORMS}}}input":
        return False
    if use.key == "appearance:android/intent:":
        # Android follows the input's named action, including an adopted
        # callout whose action ID differs from Vellum's question node name.
        appearance = element.get("appearance", "")
        intent = form.intents.get(appearance.removeprefix("intent:"))
        return intent is not None and intent.get("class") == PRINT_ACTION and _android_action_presence(use) == "owned"
    if not any(intent.get("class") == PRINT_ACTION for intent in form.intents.values()):
        return False
    bind = form.control_bind(element)
    if bind is None or _vellum_type(bind.get("type") or "") != "intent":
        return False
    node = form.node(form.control_path(element))
    if node is None or isinstance(node, tuple):
        return None
    intent = form.intents.get(_local(node))
    return intent is not None and intent.get("class") == PRINT_ACTION


# The itext forms that carry a file, as Core's Localizer keys them (``<id>;<form>``): a question label's inline
# video (``video-inline``) among them, whose file HQ ships beside a video's (``xform.py::video_references``).
MEDIA_ITEXT_FORMS = frozenset({"image", "audio", "video", "video-inline"})


# A question label's other texts, as Core's Localizer keys them (``<id>;<form>``): ``long``, ``qrcode`` and
# ``tts`` (``lib/domain/labelForms.ts``).
LABEL_TEXT_ITEXT_FORMS = frozenset({"long", "qrcode", "tts"})


def _media_itext_group(use, forms=MEDIA_ITEXT_FORMS):
    """The value of one of ``forms`` a use sits on and every value of the same text id and form across the form's
    translations, as ``(form, values by translation)``; None where the use sits on no such value."""
    form, element = _form_element(use)
    if form is None or _local(element) != "value":
        return None
    kind = element.get("form")
    text = element.getparent()
    if kind not in forms or text is None or _local(text) != "text" or not text.get("id"):
        return None
    text_id = text.get("id")
    values = {}
    for translation in form.translations:
        for candidate in _children(translation):
            if _local(candidate) != "text" or candidate.get("id") != text_id:
                continue
            for value in _children(candidate):
                if _local(value) == "value" and value.get("form") == kind:
                    values[translation] = value
    return form, values


def media_missing_in_default(use, manifest):
    """``questions/media-form-missing-in-default-language``: an image, audio, video or inline video value whose text the
    form's default translation holds without that form. Core keys each locale's forms over the default's
    (``Localizer.getLocaleData`` raises ``NoLocalizedTextException`` for a key the default lacks)."""
    group = _media_itext_group(use)
    if group is None:
        return None if _form_element(use)[0] is None else False
    form, values = group
    return form.default_translation is not None and form.default_translation not in values


def label_text_missing_in_default(use, manifest):
    """``questions/long-qrcode-or-tts-form-missing-in-default-language``: a ``long``, ``qrcode`` or ``tts`` value
    whose text the form's default translation holds without that form. Core keys each locale's forms over the
    default's (``Localizer.getLocaleData`` raises ``NoLocalizedTextException`` for a key the default lacks)."""
    group = _media_itext_group(use, LABEL_TEXT_ITEXT_FORMS)
    if group is None:
        return None if _form_element(use)[0] is None else False
    form, values = group
    return form.default_translation is not None and form.default_translation not in values


def inline_video_on_empty_help(use, manifest):
    """An otherwise empty help element keeps Android's help affordance."""
    form, value = _itext_value(use)
    if form is None:
        return None
    if value is None or value.get("form") != "video-inline":
        return False
    text_id = value.getparent().get("id")
    if "help" not in form.question_text_owners.get(text_id, ()):
        return False
    for translation in form.translations:
        for text in _children(translation):
            if _local(text) != "text" or text.get("id") != text_id:
                continue
            for candidate in _children(text):
                if _local(candidate) != "value":
                    continue
                role = candidate.get("form") or "default"
                if role == "long" or (
                    role in {"default", "markdown", "audio", "image", "video"}
                    and (len(candidate) or (candidate.text or "").strip())
                ):
                    return False
    return True


def media_blank_beside_file(use, manifest):
    """``questions/empty-media-form-beside-a-translated-file``: an image, audio, video or inline video value of a text one
    translation holds blank and another holds a file of. Vellum's save fills the blank one from the file
    (``javaRosa/itext.js::getValueOrDefault``); Core keeps the empty string as that translation's own."""
    group = _media_itext_group(use)
    if group is None:
        return None if _form_element(use)[0] is None else False
    _, values = group
    blank = [value for value in values.values() if not "".join(value.itertext()).strip()]
    return bool(blank) and len(blank) < len(values)


def readonly_input(use, manifest):
    """``questions/input-readonly-true-control-attribute``: an ``<input readonly="true()">``, which Vellum
    turns into a label (``parser.js::buildControlNodeAdaptorMap``: ``popAttr('readonly') === 'true()'`` takes the
    trigger's adaptor). Read on the element a use sits on: HQ's question reader types such an input ``Text``
    (``xform.py::_infer_vellum_type`` reads the tag, the bind's type, the mediatype and the appearance, never
    ``readonly``), so a ``mug:Trigger`` use is a ``<trigger>``'s, outside the class."""
    form, element = _form_element(use)
    if form is None:
        return None
    return _local(element) == "input" and element.get("readonly") == "true()"


# The upload mediatypes Vellum reads (parser.js::buildControlNodeAdaptorMap ``upload``, after lowercasing), as
# Core matches them: exactly (XFormParser.parseUpload).
UPLOAD_MEDIATYPES = frozenset({"image/*", "audio/*", "video/*", "application/*,text/*"})


def other_upload_mediatype(use, manifest):
    """``questions/upload-with-any-other-mediatype-or-none``: an ``<upload>`` whose mediatype is none of the
    four Vellum reads, spelled as Core matches them."""
    form, element = _form_element(use)
    if form is None:
        return None
    if _local(element) != "upload":
        return False
    return element.get("mediatype") not in UPLOAD_MEDIATYPES


def invalid_image_dimension(use, manifest):
    """The numeric extension is consumed on every upload. Only ordinary ImageWidget
    and FaceCaptureWidget use a positive setting to resize a photo."""
    form, element = _form_element(use)
    if form is None or _local(element) != "upload":
        return None
    raw = element.get(f"{{{JAVAROSA}}}imageDimensionScaledMax")
    if raw is None:
        return False
    digits = raw.removesuffix("px")
    if not re.fullmatch(r"[+-]?[0-9]+", digits):
        return True
    significant = digits.lstrip("+-").lstrip("0") or "0"
    if len(significant) > 10:
        return True
    value = (-1 if digits.startswith("-") else 1) * int(significant)
    image = element.get("mediatype") == "image/*" and element.get("appearance") != "signature"
    if value < -2147483648 or value > 2147483647 or (image and (value == 0 or value < -1)):
        return True
    return False


# Setvalues ----------------------------------------------------------------------


def authored_pollsensor(use, manifest):
    """``questions/authored-orx-pollsensor``: an ``<orx:pollsensor>`` in a form's source, which Vellum drops
    (HQ's build writes its own from ``auto_gps_capture`` and the form's ``geopoint`` binds,
    ``xform.py::XForm._add_meta_2``). HQ's build appends its own to what it builds and never to the source, so
    every ``pollsensor`` a source holds is authored, wherever it sits and whatever it carries: a use on one is in
    the class. In a local archive the element is the one HQ's build writes, which
    ``questions/hq-generated-pollsensor`` holds before this entry is asked (``manifest_usage.standing``)."""
    form, element = _form_element(use)
    if form is None:
        return None
    return _local(element) == "pollsensor"


def _setvalue(use):
    """The setvalue element a use sits on (``jr-action:setvalue``, or its ``@event``), with its form: ``(form,
    None)`` for a use on another element of a form (an event a ``pollsensor`` carries, which names the same
    ``jr-event`` as a setvalue's), and ``(None, None)`` outside a form."""
    form, element = _form_element(use)
    if form is None:
        return None, None
    if _local(element) != "setvalue":
        return form, None
    return form, element


# What HQ's build writes into a form's meta block (xform.py::XForm._add_meta_2): each setvalue's target under
# the data root's meta, its event and its value.
HQ_META_SETVALUES = frozenset(
    {
        ("deviceID", "xforms-ready", "instance('commcaresession')/session/context/deviceid"),
        ("timeStart", "xforms-ready", "now()"),
        ("timeEnd", "xforms-revalidate", "now()"),
        ("username", "xforms-ready", "instance('commcaresession')/session/context/username"),
        ("userID", "xforms-ready", "instance('commcaresession')/session/context/userid"),
        ("instanceID", "xforms-ready", "uuid()"),
        ("appVersion", "xforms-ready", "instance('commcaresession')/session/context/appversion"),
        (
            "drift",
            "xforms-revalidate",
            "if(count(instance('commcaresession')/session/context/drift) = 1, "
            "instance('commcaresession')/session/context/drift, '')",
        ),
    }
)


def _core_action_attribute(element, local):
    """The attribute Core reads as an action's ``local``, as ``(its name, its value)``: the first of that local
    name in any namespace (``XFormParser.parseSetValueAction`` asks kxml2's ``Element.getAttributeValue(null,
    local)``, which matches a name whatever its namespace), the form builder's ``vellum:`` shadows left out, since
    HQ's build and Nova's local archive strip them before a device reads the form (``strip_vellum_ns_attributes``);
    None where it holds none."""
    for name, value in element.attrib.items():
        qualified = etree.QName(name)
        if qualified.localname == local and qualified.namespace != VELLUM:
            return name, value
    return None


def _xml_whitespace(text):
    """Whether ``text`` is XML's whitespace alone, which Core's parser drops between elements (``getXMLDocument``)."""
    return all(character in " \t\n\r" for character in text or "")


SETVALUE_HELD, SETVALUE_OTHER = "held", "other"


def _setvalue_spelling(setvalue):
    """Whether Core reads a setvalue as Nova writes one, the only spelling Nova's reader gives a target
    (``xform/model.ts::heldSetvalueRef``): no ``bind``, which Core reads in place of ``ref``; a plain ``ref`` that
    is an absolute path, where Core resolves a relative one from ``/``; a plain ``value``, where Core sets the
    element's text when it has none; a plain ``event`` or none; and nothing inside it. ``SETVALUE_HELD``,
    ``SETVALUE_OTHER``, or None where the port of Core's lexer does not read the ``ref``."""
    if _core_action_attribute(setvalue, "bind") is not None:
        return SETVALUE_OTHER
    ref = _core_action_attribute(setvalue, "ref")
    value = _core_action_attribute(setvalue, "value")
    event = _core_action_attribute(setvalue, "event")
    if ref is None or ref[0] != "ref" or value is None or value[0] != "value":
        return SETVALUE_OTHER
    if event is not None and event[0] != "event":
        return SETVALUE_OTHER
    if len(setvalue) or not _xml_whitespace(setvalue.text):
        return SETVALUE_OTHER
    found = xpath_tokens(ref[1])
    if found is None:
        return None
    return SETVALUE_HELD if found and found[0].kind == "SLASH" else SETVALUE_OTHER


def _held_ref(setvalue):
    """A setvalue's ``ref``, stripped, where Core reads it as Nova writes one (``_setvalue_spelling``), else None."""
    return setvalue.get("ref").strip() if _setvalue_spelling(setvalue) == SETVALUE_HELD else None


def _target(form, setvalue):
    """A setvalue's target node (an element, or ``(element, attribute)``) where Core reads it as Nova writes one
    (``_held_ref``), or None."""
    return form.node(_held_ref(setvalue))


def _unplaced_target(form, setvalue):
    """What a class of a setvalue's target says of one ``_target`` places nowhere: False outside the model, and for
    one Core reads otherwise than Nova writes, which is a form-level setvalue (``form_level_setvalue``) and no
    question's default; None for a model setvalue in Nova's spelling whose ``ref`` names no node here, or whose
    ``ref`` the port of Core's lexer does not read."""
    if not _model_level(form, setvalue) or _setvalue_spelling(setvalue) == SETVALUE_OTHER:
        return False
    return None


def _target_element(target):
    return target[0] if isinstance(target, tuple) else target


def _built_by_hq(form, setvalue, target):
    """Whether a setvalue is one HQ's build writes: one of its meta block's, or one into a case block it built
    from the form's actions (``XForm.add_case_and_meta``)."""
    held = form.holder(_target_element(target))
    if held is None:
        return False
    kind, holder = held
    if kind == "meta":
        name = _local(target) if not isinstance(target, tuple) else None
        return (name, setvalue.get("event") or "xforms-ready", setvalue.get("value")) in HQ_META_SETVALUES
    return kind == "case-block"


def _is_mug(form, target):
    """Whether Vellum's parser makes a question of a node (``form.getMugByPath`` finds one): an element of the
    main instance below its root, outside a SaveToCase node's content (``saveToCase.js``'s
    ``parseDataNode`` reads none of it) and outside the blocks HQ's build writes, and not a model
    iteration's ``item`` (the iteration's own path)."""
    if isinstance(target, tuple) or target is form.data_root:
        return False
    held = form.holder(target)
    if held is not None and not (held[0] == "save-to-case" and held[1] is target):
        return False
    parent = target.getparent()
    return not (_local(target) == "item" and parent is not None and parent in form.model_repeats)


def _model_iteration_setvalue(form, setvalue):
    """Whether a setvalue is one Vellum's model iteration takes as its own (``modeliteration.js``
    ``setvalueData``, matched by event and ref): the container's ``@ids`` and ``@count`` (``xforms-ready``, or
    ``jr-insert`` where the container is nested in a repeat) and its ``item/@index`` and ``item/@id``
    (``jr-insert``), each spelled as Nova writes one (``_held_ref``)."""
    for container in form.model_repeats:
        path = form.paths[container]
        parent = container.getparent()
        nested = parent is not None and parent in form.paths and form.in_repeat(form.paths[parent])
        top = "jr-insert" if nested else "xforms-ready"
        if (setvalue.get("event"), _held_ref(setvalue)) in {
            (top, f"{path}/@ids"),
            (top, f"{path}/@count"),
            ("jr-insert", f"{path}/item/@index"),
            ("jr-insert", f"{path}/item/@id"),
        }:
            return True
    return False


def _creates(node):
    """Whether a SaveToCase node creates its case (``saveToCase.js::createsCase``: its case holds a
    ``create``)."""
    case = node.find(f"{{{CASE}}}case")
    return case is not None and case.find(f"{{{CASE}}}create") is not None


def _save_to_case_create_id(form, setvalue, target):
    """The SaveToCase node whose created case's id a setvalue sets (``saveToCase.js::handleMugParseFinish``
    takes it as the node's Case ID), or None."""
    if not isinstance(target, tuple) or target[1] != "case_id":
        return None
    case = target[0]
    node = case.getparent()
    if case.tag != f"{{{CASE}}}case" or node is None or node.get(f"{{{VELLUM}}}role") != "SaveToCase":
        return None
    return node if _creates(node) else None


def _model_level(form, setvalue):
    """Whether a setvalue is one Vellum's parser reads as a setvalue at all (``head > model > setvalue``)."""
    return setvalue.getparent() is form.model and setvalue.tag == f"{{{XFORMS}}}setvalue"


def _default_value(form, setvalue, target):
    """Whether Vellum reads a setvalue as its question's Default Value (``parser.js::parseSetValue``: a
    question at its ref, and the event ``xforms-ready`` or ``jr-insert``)."""
    return (
        _model_level(form, setvalue)
        and setvalue.get("event") in ("xforms-ready", "jr-insert")
        and target is not None
        and _is_mug(form, target)
    )


def default_other_than_blank_on_a_capture_question(use, manifest):
    """``questions/default-other-than-blank-on-a-capture-question``: an attachment question's Default Value
    anything but the blank string literal, or nonempty text on its data node.
    Web Apps clears a starting file as the form opens and submits nothing for it, and Android's ``MediaWidget``
    looks for the named file in the form's own folder and stops the form. A value Core's lexer refuses, or this
    port does not read, is not settled here: None."""
    form, setvalue = _setvalue(use)
    if form is None:
        return None
    if setvalue is None:
        _, data = _data_node(use)
        return _instance_text_value(form, data) and _attachment_answer(form, data)
    target = _target(form, setvalue)
    if target is None:
        return _unplaced_target(form, setvalue)
    if not _default_value(form, setvalue, target) or isinstance(target, tuple):
        return False
    if not _attachment_answer(form, target):
        return False
    found = xpath_tokens(setvalue.get("value") or "")
    if found is None:
        return None
    return not (len(found) == 1 and found[0].kind == "STR" and found[0].text[1:-1] == "")


def default_event_mismatching_placement(use, manifest):
    """``questions/a-default-value-s-setvalue-whose-event-does-not-match-…``: a setvalue Vellum reads as a
    Default Value whose event does not match where the question sits, which a save rewrites
    (``defaultOptions.getSetValues``: ``jr-insert`` in a repeat, ``xforms-ready`` outside one, by
    ``isInRepeat``)."""
    form, setvalue = _setvalue(use)
    if form is None:
        return None
    if setvalue is None:
        return False  # an event on another element of the form, no setvalue
    target = _target(form, setvalue)
    if target is None:
        return _unplaced_target(form, setvalue)
    if not _default_value(form, setvalue, target):
        return False
    inside = form.in_repeat(form.paths[target])
    return (setvalue.get("event") == "jr-insert") != inside


def form_level_setvalue(use, manifest):
    """``questions/setvalue-event-xforms-value-changed-authored-xforms-revalidate``: a setvalue Vellum keeps
    only as a form-level setvalue: one its parser reads (``head > model > setvalue``) that is no question's
    Default Value (``parser.js::parseSetValue``) and that no plugin takes as its own (a model iteration's,
    ``modeliteration.js``; a SaveToCase create's Case ID, ``saveToCase.js``); and one Core reads otherwise than
    Nova writes a setvalue (``_setvalue_spelling``: a ``bind``, a relative ``ref``, a ``ref``, ``value`` or
    ``event`` of another namespace before the plain one, no ``value``, or content), whose target Core and the form
    builder read apart, so no question's default is what Core sets. What HQ's build writes is no authored
    setvalue."""
    form, setvalue = _setvalue(use)
    if form is None:
        return None
    if setvalue is None:
        return False  # an event on another element of the form, no setvalue
    if not _model_level(form, setvalue):
        return False  # an action nested in a control is that row's
    if _setvalue_spelling(setvalue) == SETVALUE_OTHER:
        return True
    target = _target(form, setvalue)
    if target is None:
        return None
    if _built_by_hq(form, setvalue, target):
        return False
    if _default_value(form, setvalue, target):
        return False
    if _model_iteration_setvalue(form, setvalue) or _save_to_case_create_id(form, setvalue, target) is not None:
        return False
    return True


def savetocase_blank_create_id(use, manifest):
    """``questions/savetocase-create-at-the-form-root-whose-authored-case-id-…``: the Case ID of a SaveToCase
    create at the form root (its ``xforms-ready`` setvalue, ``saveToCase.js::getSetValues``) that is blank on
    every opening. Read where Core's parse of the value decides it: a call to ``uuid()`` alone, or a read of
    the session or another instance, can give a value on some opening (not blank); an empty string literal is
    blank. A read of the form's own answers depends on the load's order (README, "Load-time values"), which
    the export alone does not settle: None."""
    form, setvalue = _setvalue(use)
    if form is None:
        return None
    if setvalue is None:
        return False  # an event on another element of the form, no setvalue
    target = _target(form, setvalue)
    if target is None:
        return _unplaced_target(form, setvalue)
    node = _save_to_case_create_id(form, setvalue, target)
    if node is None or form.in_repeat(form.paths[node]) or setvalue.get("event") != "xforms-ready":
        return False
    parsed = form.parsed(setvalue.get("value"))
    if parsed is None or "error" in parsed:
        return None
    if parsed["functions"] == ["uuid"] and not parsed["expressions"]:
        return False
    if parsed["roots"] == ["instance"] and parsed["instancePaths"] and not parsed["functions"]:
        return False
    if parsed["expressions"] == ["XPathStringLiteral"] and not parsed["functions"]:
        return setvalue.get("value").strip() in ("''", '""')
    return None


def action_nested_in_control(use, manifest):
    """``questions/actions-nested-inside-controls``: an action inside a body control (Vellum drops it, or keeps
    it as a read-only control)."""
    form, element = _form_element(use)
    if form is None:
        return None
    body = form.root.find(f"{{{XHTML}}}body")
    node = element.getparent()
    while node is not None:
        if node is body:
            return True
        node = node.getparent()
    return False


def foreign_namespace_model_child(use, manifest):
    """``questions/unknown-namespace-model-children-…``: a ``<model>`` child Core dispatches by its local name
    (``XFormParser.parseModel``) in a namespace other than XForms'."""
    form, element = _form_element(use)
    if form is None:
        return None
    parent = element.getparent()
    return parent is not None and _local(parent) == "model" and etree.QName(element).namespace != XFORMS


# Repeat counts ------------------------------------------------------------------


def _counted_repeat(use):
    """The ``<repeat>`` a use stands for (``jr-control:repeat``; ``jr-control:group`` for the group around
    one, which Vellum reads with it as one Repeat; ``mug:Repeat`` at the group or the repeat), with its
    form; (form, None) for a use that stands for no repeat."""
    form, element = _form_element(use)
    if form is None:
        return None, None
    if _local(element) == "repeat":
        return form, element
    if _local(element) == "group":
        repeats = [child for child in _children(element) if _local(child) == "repeat"]
        return form, (repeats[0] if len(repeats) == 1 else None)
    return form, None


def _count_target(use):
    """A repeat's ``jr:count`` and what it names: (form, count text, Core's parse, whether it is one path,
    node), or a verdict where the use stands for no counted repeat."""
    form, repeat = _counted_repeat(use)
    if form is None:
        return None
    if repeat is None or repeat.get(f"{{{JAVAROSA}}}count") is None:
        return False
    text = repeat.get(f"{{{JAVAROSA}}}count")
    parsed = form.parsed(text)
    if parsed is None:
        return None
    tree = form.readings.trees.get(text) if form.readings is not None else None
    return form, text, parsed, _path_kind(parsed, tree), form.node(text)


def _path_kind(parsed, tree):
    """Whether an expression is one location path, as ``XPathReference.getPathExpr`` requires a count to be:
    False where Core refuses it, else by its structure as HQ's XPath grammar reads it (a predicate's parts
    are the path's), else by Core's parse where that holds a path alone; None where neither tells."""
    if "error" in parsed:
        return False
    if tree is not None:
        return tree[0] == "path"
    if parsed["expressions"] == ["XPathPathExpr"] and not parsed["functions"]:
        return True
    return None


def count_outside_form_data(use, manifest):
    """``questions/jr-count-naming-a-node-in-a-secondary-instance-or-no-node``: a ``jr:count`` path through
    another instance, or naming no node of the form's own data."""
    held = _count_target(use)
    if not isinstance(held, tuple):
        return held
    _, _, parsed, path, node = held
    if not path:
        return path  # a count that is no path is HQ's build's (count-not-a-path, which the bar reports)
    if "instance" in parsed["roots"]:
        return True
    if parsed["roots"]:
        return None  # a path from current(), which names its node by where it is read
    return node is None


def _count_question(held):
    """What a ``jr:count`` path names: ``(form, its control or None, its bind or None, node)``, or None."""
    if not isinstance(held, tuple):
        return None
    form, text, parsed, path, node = held
    if not path or parsed["roots"] or node is None:
        return None
    controls = form.question_controls(text)
    return form, (controls[0] if controls else None), form.bind(text), node


def count_from_decimal_question(use, manifest):
    """``questions/jr-count-naming-a-decimal-question``: a ``jr:count`` naming a question Core reads as a
    decimal."""
    held = _count_target(use)
    if isinstance(held, tuple) and held[3] is None:
        return None  # whether the count is one path is not read
    named = _count_question(held)
    if named is None:
        return held if not isinstance(held, tuple) else False
    _, control, bind, _ = named
    if control is None or bind is None or bind.get("type") is None:
        return False
    return "DATATYPE_DECIMAL" in _core_datatypes(manifest, bind.get("type"))


def _integer_choices(control):
    """Whether every choice of a single select is an integer's text (Core parses the chosen value as it parses
    an integer answer)."""
    items = [child for child in _children(control) if _local(child) == "item"]
    if not items or len(items) != len(_children(control)) - sum(
        1 for child in _children(control) if _local(child) in ("label", "hint", "help", "alert")
    ):
        return False
    for item in items:
        value = item.find(f"{{{XFORMS}}}value")
        text = (value.text or "").strip() if value is not None else ""
        if not text or not text.lstrip("-").isdigit():
            return False
    return True


def count_from_other_question(use, manifest):
    """``questions/jr-count-naming-any-other-question-kind-…``: a ``jr:count`` naming a question that is
    neither an integer one, a decimal one (its own row), nor a single select whose every choice is an
    integer, or naming a label or a group. A node no control names is no question here (a hidden value, or
    an attribute such as a model iteration's ``@count``)."""
    held = _count_target(use)
    if isinstance(held, tuple) and held[3] is None:
        return None  # whether the count is one path is not read
    named = _count_question(held)
    if named is None:
        return held if not isinstance(held, tuple) else False
    _, control, bind, _ = named
    if control is None:
        return False
    local = _local(control)
    if local in ("group", "repeat", "trigger"):
        return True
    if local == "select1" and _integer_choices(control):
        return False
    datatypes = set(_core_datatypes(manifest, bind.get("type"))) if bind is not None and bind.get("type") else set()
    if local == "input" and datatypes & {"DATATYPE_INTEGER", "DATATYPE_LONG"}:
        return False
    return "DATATYPE_DECIMAL" not in datatypes or local != "input"


def count_from_non_integer_hidden_value(use, manifest):
    """``questions/jr-count-naming-a-hidden-value-whose-calculate-is-not-an-integer…``: a ``jr:count`` naming
    a hidden value (an element no control names, whose bind calculates it) whose calculate is not an
    integer in Nova's types, read over the calculate's structure as HQ's XPath grammar reads it (the
    observation's ``trees``, ``_integer``)."""
    held = _count_target(use)
    if isinstance(held, tuple) and held[3] is None:
        return None  # whether the count is one path is not read
    named = _count_question(held)
    if named is None:
        return held if not isinstance(held, tuple) else False
    form, control, bind, node = named
    if control is not None or isinstance(node, tuple) or bind is None or bind.get("calculate") is None:
        return False
    integer = _integer_calculate(form, bind.get("calculate"), manifest, frozenset())
    return None if integer is None else not integer


def _integer_calculate(form, text, manifest, seen):
    tree = form.readings.trees.get(text) if form.readings is not None else None
    if tree is None or text in seen:
        return None
    return _integer(form, tree, manifest, seen | {text})


# Nova's types of expression values (lib/domain/expression/typeChecker.ts: a number
# literal is an integer when Number.isInteger holds of it, ``literalType``; ``+``, ``-``, ``*`` and ``mod`` of
# two integers are an integer and of anything else a decimal, ``arith``; ``count`` is an integer; ``if`` is
# its branches' type), with XPath's ``div``, true division, a decimal (the row's own example, ``/data/a div
# 2``) and a comparison or ``and``/``or`` a truth value, which is no integer. ``int()`` gives an integer
# (Core's ``XPathIntFunc``, the explicit spelling Nova's own count rule asks for).
INTEGER_CALLS = frozenset({"count", "count-selected", "int"})
TRUTH_OPERATORS = frozenset({"=", "!=", "<", "<=", ">", ">=", "and", "or"})


def _integer(form, tree, manifest, seen):
    """Whether Nova's types read an expression's value as an integer: True, False (a decimal, text or truth
    value), or None where it holds a part whose type this does not read."""
    kind = tree[0]
    if kind == "number":
        return float(tree[1]).is_integer()
    if kind == "text":
        return False
    if kind == "negative":
        return _integer(form, tree[1], manifest, seen)
    if kind == "binary":
        op = tree[1]
        if op in TRUTH_OPERATORS or op == "div":
            return False
        if op in ("+", "-", "*", "mod"):
            sides = [_integer(form, side, manifest, seen) for side in tree[2:]]
            if False in sides:
                return False
            return True if all(sides) else None
        return None
    if kind == "call":
        name, arguments = tree[1], tree[2]
        if name in INTEGER_CALLS:
            return True
        if name == "if" and len(arguments) == 3:
            branches = [_integer(form, branch, manifest, seen) for branch in arguments[1:]]
            if False in branches:
                return False
            return True if all(branches) else None
        return None
    if kind == "path":
        return _integer_node(form, tree[2], manifest, seen) if tree[1] == "absolute" else None
    return None


def _integer_node(form, path, manifest, seen):
    """Whether Nova's types read a node a path names as an integer: an integer question, a single select whose
    every choice is an integer, or a hidden value whose calculate is one."""
    node = form.node(path)
    if node is None:
        return None
    controls = form.question_controls(path)
    if controls:
        control = controls[0]
        if _local(control) == "select1" and _integer_choices(control):
            return True
        bind = form.bind(path)
        datatypes = set(_core_datatypes(manifest, bind.get("type"))) if bind is not None and bind.get("type") else set()
        return _local(control) == "input" and bool(datatypes & {"DATATYPE_INTEGER", "DATATYPE_LONG"})
    bind = form.bind(path)
    if bind is None or bind.get("calculate") is None:
        return None
    return _integer_calculate(form, bind.get("calculate"), manifest, seen)


# Appearances --------------------------------------------------------------------


@dataclass(frozen=True)
class AppearanceRule:
    """One runtime read of an appearance as the surface records it (an ``appearance:<reader>/<token>`` item's
    ``reads``): the item, its reader and token, how the read matches and its case handling, and the elements
    whose appearance it reads (``holders``, ``controls`` and ``datatypes``, each empty where it reads any)."""

    key: str
    reader: str
    token: str
    match: str
    case: str
    holders: frozenset = frozenset()
    controls: frozenset = frozenset()
    datatypes: frozenset = frozenset()

    def reads(self, facts):
        """Whether the read compares the appearance of an element of these facts (``element_facts``)."""
        holder, control, datatype = facts
        return (
            (not self.holders or holder in self.holders)
            and (not self.controls or control in self.controls)
            and (not self.datatypes or datatype in self.datatypes)
        )


@cache
def appearance_rules(manifest):
    """Every appearance read the surface records, one rule each."""
    rules = []
    for key, item in sorted(manifest.items.items()):
        if not key.startswith("appearance:"):
            continue
        reader, token = key.split(":", 1)[1].split("/", 1)
        for read in item.get("reads") or ():
            rules.append(
                AppearanceRule(
                    key,
                    reader,
                    token,
                    read["match"],
                    read["case"],
                    frozenset(read.get("holders") or ()),
                    frozenset(read.get("controls") or ()),
                    frozenset(read.get("datatypes") or ()),
                )
            )
    return tuple(rules)


def _cased(text, case):
    return text.lower() if case in ("lowercased", "ignore-case") else text


def appearance_matches(value, rule):
    """Whether a read's rule, as the surface records it, acts on this appearance value."""
    text = _cased(value, rule.case)
    wanted = rule.token.lower() if rule.case == "ignore-case" else rule.token
    match = rule.match
    if match == "whole":
        return text == wanted
    if match in ("contains", "index"):
        return wanted in text
    if match == "prefix":
        return text.startswith(wanted)
    if match == 'token split on " "':
        return wanted in text.split(" ")
    if match == "token split on /\\s+/":
        return wanted in text.split()
    if match == 'token-regex split on " "':
        return any(re.search(rule.token, part) for part in text.split(" "))
    if match == 'word 1 split on " "':
        words = text.split(" ")
        return len(words) > 1 and words[1] == wanted
    raise AppearanceRuleUnknown(
        f"The surface records an appearance read matched by {match!r}, which the manifest check does not know how"
        " to apply; teach proof/checks/manifest_value_classes.py::appearance_matches that rule."
    )


class AppearanceRuleUnknown(ValueError):
    """The surface records an appearance read by a rule the check cannot apply."""


# The control type Core gives an ``<upload>`` by its mediatype (XFormParser.parseUpload, which compares the whole
# attribute); any other mediatype keeps the handler's CONTROL_UPLOAD.
UPLOAD_CONTROLS = {
    "image/*": "CONTROL_IMAGE_CHOOSE",
    "audio/*": "CONTROL_AUDIO_CAPTURE",
    "video/*": "CONTROL_VIDEO_CAPTURE",
    "application/*,text/*": "CONTROL_DOCUMENT_UPLOAD",
}
# What XFormParser.parseGroup builds a GroupDef for (a ``jr-control`` handler's ``core.passes``).
CONTAINERS = frozenset({"CONTAINER_GROUP", "CONTAINER_REPEAT"})


def element_facts(manifest, form, element):
    """What Core builds of a body element whose appearance a runtime reads, as the appearance reads name it:
    ``(holder, control type, data type)``. A group or repeat is ``("group", None, None)`` (a ``GroupDef``,
    ``XFormParser.parseGroup``); a question is ``("question", control, datatype)``: the control type its handler
    passes (``jr-control``'s ``core.passes``; an ``<upload>``'s by its mediatype, ``UPLOAD_CONTROLS``) and the data
    type Core reads its bind's ``type`` as (``jr-type``'s ``datatypes``; ``DATATYPE_NULL`` where its bind gives
    none, ``XFormParser.getDataType``); any other element is ``(None, None, None)``, whose appearance no read
    restricted to questions or groups compares."""
    local = _local(element)
    item = manifest.item(f"jr-control:{local}") or {}
    passes = {constant.rsplit(".", 1)[-1] for constant in ((item.get("core") or {}).get("passes") or ())}
    if passes & CONTAINERS:
        return "group", None, None
    controls = sorted(constant for constant in passes if constant.startswith("CONTROL_"))
    if not controls:
        return None, None, None
    control = UPLOAD_CONTROLS.get(element.get("mediatype"), controls[0]) if local == "upload" else controls[0]
    bind = form.control_bind(element) if isinstance(form, Form) else None
    kind = bind.get("type") if bind is not None else None
    datatype = _core_datatypes(manifest, kind)[0] if kind else "DATATYPE_NULL"
    return "question", control, datatype


# The values Android matches inside an appearance (``contains`` and ``index`` reads) on each element it reads them
# on, by the widget that reads them (``WidgetFactory``, ``BarcodeWidget``, ``DatePrototypeFactory``, ``ImageWidget``).
INSIDE_MATCHES = frozenset({"contains", "index"})
ANDROID_INSIDE = {
    "select1": frozenset({"compact", "quick", "-", "combobox", "multiword", "fuzzy"}),
    "select": frozenset({"compact", "-"}),
    "barcode": frozenset({"editable"}),
    "date": frozenset({"gregorian", "cancel"}),
    "image": frozenset({"acquire", "overlay-small"}),
    "audio": frozenset({"legacy"}),
}


def _android_kind(facts):
    """The widget family Android builds a question of these facts with, among those that match values inside an
    appearance (``WidgetFactory.createWidgetFromPrompt`` by control type, ``buildBasicWidget`` by data type)."""
    holder, control, datatype = facts
    by_control = {
        "CONTROL_SELECT_ONE": "select1",
        "CONTROL_SELECT_MULTI": "select",
        "CONTROL_IMAGE_CHOOSE": "image",
        "CONTROL_AUDIO_CAPTURE": "audio",
    }
    if control in by_control:
        return by_control[control]
    if control in ("CONTROL_INPUT", "CONTROL_SECRET"):
        return {"DATATYPE_BARCODE": "barcode", "DATATYPE_DATE": "date"}.get(datatype)
    return None


def android_inside_match_other(use, manifest):
    """``questions/any-other-single-string-no-row-names-that-holds-a-value-android…``: a single string (one token)
    no row names that holds a value Android matches inside it, other than one Android reads exactly as it reads a
    held value while Web Apps ignores each value inside it (the HELD row beside it,
    ``android-inside-match-as-held-value``). Android's inside matches are the ``contains`` and ``index`` reads the
    surface records on the element's control and data type (none on a group); which of them Android takes, and
    so how it reads the string, is its widget's choice:

    - a single select (``WidgetFactory.buildSelectOne``): a string holding ``compact`` is a grid
      (``buildCompactSelectOne``: auto-advancing where it holds ``quick``, its column count the text after its
      first ``-`` where that is an integer, else none), as ``compact``, ``compact-N``, ``quick compact-N`` and the
      multi-token ``quick compact`` are, and Web Apps reads none of ``compact``, ``quick`` and ``-``; otherwise a
      string holding ``combobox`` (not ``minimal``) is a combobox (``buildComboboxSelectOne`` reads ``multiword``
      and ``fuzzy`` inside it), while Web Apps reads ``combobox`` only as a whole token
      (``form_ui.js::getMatchingStyles``), so every such string but ``combobox`` itself is in the class
      (``combobox2``); Android reads nothing else inside it.
    - a multiple select (``buildSelectMulti``): a string holding ``compact`` is a grid, as ``compact`` and
      ``compact-N`` are.
    - a barcode (``BarcodeWidget``: ``editable``), a date (``buildBasicWidget``: ``gregorian``, and
      ``DatePrototypeFactory``: ``cancel``), an image (``ImageWidget``: ``acquire``, ``overlay-small``) and an
      audio capture (``createWidgetFromPrompt``: ``legacy``): Android reads each value inside the string as it
      reads the value alone, which a row holds.

    Where Android matches a value inside the string that this does not know of on that element, or Web Apps reads
    one it takes Web Apps to ignore, the export alone does not settle it here: None."""
    form, element = _form_element(use)
    if form is None:
        return None
    value = element.get("appearance")
    if value is None:
        return None
    if len(value.split()) != 1 or value != value.strip():
        return False  # a multi-token string, or one holding white space, is other rows'
    facts = element_facts(manifest, form, element)
    rules = appearance_rules(manifest)
    inside = {
        rule.token
        for rule in rules
        if rule.reader == "android"
        and rule.match in INSIDE_MATCHES
        and rule.reads(facts)
        and appearance_matches(value, rule)
    }
    if not inside:
        return False
    kind = _android_kind(facts)
    if kind is None or inside - ANDROID_INSIDE[kind]:
        return None
    if kind == "select1":
        if "compact" not in value and value != "minimal" and "combobox" in value:
            return value != "combobox"
        inside -= {"combobox", "multiword", "fuzzy"}  # read only in a combobox, which a grid is not
    web_apps = {rule.token for rule in rules if rule.reader == "web-apps"}
    return None if inside & web_apps else False


# The app JSON -------------------------------------------------------------------

FORMS = ("Form", "AdvancedForm", "ShadowForm")
MODULES = ("Module", "AdvancedModule", "ShadowModule")


def _json(use):
    return use.at if isinstance(use.at, JsonAt) else None


def _scope_reader(classes, test):
    """A reader of the innermost object of one of ``classes`` the use sits in: ``test(at, that object)``, or
    None for a use that sits in no such object (or in no app JSON)."""

    def reader(use, manifest):
        at = _json(use)
        if at is None:
            return None
        held = at.nearest(*classes)
        if held is None:
            return None
        return test(at, held)

    return reader


def _condition(action):
    """An action's condition type as HQ reads it (``FormActionCondition``, ``never`` by default)."""
    condition = (action or {}).get("condition") or {}
    return condition.get("type") or "never"


def _active(action):
    """Whether HQ reads an action as active (``FormAction.is_active``: its condition is ``if`` or
    ``always``)."""
    return _condition(action) in ("if", "always")


def _actions(form):
    return form.get("actions") or {}


def _subcases(form):
    return [subcase for subcase in _actions(form).get("subcases") or [] if isinstance(subcase, dict)]


def _requires(form):
    return form.get("requires") or "none"


def _in_actions(at, form, *names):
    """Whether a use sits in one of a form's actions named ``names`` (in it, on its slot of the form's
    ``actions``, or on the form or its ``actions`` as a whole, which hold every action): a use in another
    action is in no class about these."""
    actions = _actions(form)
    held = []
    for name in names:
        action = actions.get(name)
        held += action if isinstance(action, list) else [action]  # subcases are a list of actions
    for cls, value in reversed(at.scope):
        if any(value is action for action in held if action is not None):
            return True
        if cls == "FormActions":
            return at.key in (None, *names) if value is at.owner else False
        if cls in FORMS:
            return True
    return True


# Nova's floor for an app's CommCare version (application-and-settings/34-hq-build-spec-at-or-above-nova-s-floor-2-57).
VERSION_FLOOR = (2, 57)


def _version(text):
    parts = []
    for part in str(text).split("."):
        if not part.isdigit():
            return None
        parts.append(int(part))
    return tuple(parts)


def below_floor(use, manifest):
    """``application-and-settings/34p-hq-build-spec-below-nova-s-floor``: an app whose ``build_spec`` version is
    below Nova's floor (2.57, the row above's)."""
    at = _json(use)
    if at is None:
        return None
    spec = at.app.doc.get("build_spec")
    if not isinstance(spec, dict) or spec.get("version") in (None, ""):
        return False
    version = _version(spec["version"])
    return None if version is None else version < VERSION_FLOOR


def only_hierarchical_fixture(use, manifest):
    """``application-and-settings/50pp-…``: ``location_fixture_restore`` = ``only_hierarchical_fixture``."""
    at = _json(use)
    return None if at is None else at.app.doc.get("location_fixture_restore") == "only_hierarchical_fixture"


# HQ's grammar of a language code (models/applications.py::validate_lang).
LANGUAGE_CODE = re.compile(r"^[a-z]{2,3}(-[a-z]*)?$")


def invalid_or_repeated_code(use, manifest):
    """``application-and-settings/a-non-empty-langs-code-outside-that-grammar-or-repeated``: a non-empty
    ``langs`` code outside HQ's grammar (``validate_lang``), or one listed twice."""
    at = _json(use)
    if at is None:
        return None
    langs = [code for code in at.app.doc.get("langs") or [] if isinstance(code, str)]
    codes = [code for code in langs if code]
    return any(not LANGUAGE_CODE.match(code) for code in codes) or len(set(codes)) != len(codes)


def _hq_spelled(text):
    """A text as HQ's build writes it into an app strings file (``commcare_translations.dumps``,
    ``lib/commcare/localeFile.ts::hqLocaleFileValue``): a Python-blank text as one non-breaking space, each line break
    as ``\\n``, then each ``#`` no backslash precedes as ``\\#``."""
    if not text.strip():
        return "\u00a0"
    lines = text.replace("\n", "\\n")
    return "".join(
        "\\#" if unit == "#" and (index == 0 or lines[index - 1] != "\\") else unit for index, unit in enumerate(lines)
    )


def _core_locale_key(line):
    """The key one line of a locale file defines as Core's ``LocalizationUtils.parseAndAdd`` reads it
    (``lib/commcare/localeFile.ts::readLocaleLineAsCore``): the line trimmed as Java's ``String.trim()`` does, cut at
    its first ``#`` no backslash precedes, then what stands before its first ``=``; None where no ``=`` stands there or
    nothing follows it."""
    read = line.strip(CORE_LINE_END_TRIMMED)
    start = 0
    while (at := read.find("#", start)) != -1:
        if at == 0 or read[at - 1] != "\\":
            read = read[:at]
            break
        start = at + 1
    equal = read.find("=")
    if equal == -1 or equal == len(read) - 1:
        return None
    return read[:equal]


def _key_defined_after_line_end(text):
    """The app string the rest of a text after a carriage return defines in the file HQ's build writes it into, or
    None (``lib/commcare/reader/heldText.ts::keyDefinedAfterLineEnd``): ``dumps`` leaves a carriage return as it is,
    and Core reads each line after it as a line of its own."""
    if not text.strip():
        return None
    for line in _hq_spelled(text).split("\r")[1:]:
        key = _core_locale_key(line)
        if key:
            return key
    return None


def translation_key_not_its_own(use, manifest):
    """``application-and-settings/translations-key-that-is-no-locale-record-under-its-own-name``: a key of an app
    language's ``translations`` that is no locale record under its own name (``app_strings.is_locale_file_key``,
    ``lib/commcare/localeFile.ts::isLocaleFileKey``), which HQ's build writes stripped and on one line, so it sets
    another string or none (``lib/commcare/reader/appShell.ts::readTranslations``). A language the app does not hold
    is read by nothing (another class), and a key whose value's rest after a carriage return defines an app string is
    the carriage-return entry's, which the reader refuses at that key first."""
    at = _json(use)
    if at is None or at.key != "translations" or at.scope[-1][0] not in ("Application", "LinkedApplication"):
        return None
    translations = at.value
    if not isinstance(translations, dict):
        return None
    langs = at.owner.get("langs")
    held = {code for code in langs if isinstance(code, str)} if isinstance(langs, list) else set()
    for lang, strings in translations.items():
        if lang not in held or not isinstance(strings, dict):
            continue
        for key, value in strings.items():
            if isinstance(value, str) and _key_defined_after_line_end(value) is not None:
                continue
            if not is_locale_file_key(key):
                return True
    return False



def generated_case_image(use, manifest):
    """A generated locale supplies a file for the saved image rule of an active view."""
    at = _json(use)
    if at is None or at.key != "translations" or not isinstance(at.value, dict):
        return None
    document = at.app.doc
    languages = document.get("langs") or []
    images = set()
    for menu, module in enumerate(document.get("modules") or []):
        if not isinstance(module, dict) or not module.get("case_type"):
            continue
        details = module.get("case_details")
        if not isinstance(details, dict):
            continue
        search = module.get("search_config") or {}
        separate_search = (
            isinstance(search, dict)
            and (search.get("properties") or search.get("default_properties"))
            and not (search.get("auto_launch") and search.get("inline_search"))
            and not (details.get("short") or {}).get("custom_xml")
        )
        surfaces = ("case", "search") if separate_search else ("case",)
        for side in ("short", "long"):
            detail = details.get(side)
            if not isinstance(detail, dict):
                continue
            for position, column in enumerate(detail.get("columns") or [], start=1):
                if not isinstance(column, dict) or column.get("model") != "case":
                    continue
                if column.get("format") not in ("enum-image", "clickable-icon"):
                    continue
                field = str(column.get("field", "")).replace("#", "").replace("=", "")
                for item in column.get("enum") or []:
                    if not isinstance(item, dict) or not isinstance(raw := item.get("key"), str):
                        continue
                    variable = (
                        f"k{raw}" if re.fullmatch(r"\w*", raw)
                        else f"h{hashlib.md5(raw.encode()).hexdigest()[:8]}"
                    )
                    for surface in surfaces:
                        images.add(f"m{menu}.{surface}_{side}.case_{field}_{position}.enum.{variable}")
    return any(
        isinstance(path, str) and path and "\x00" not in path and _key_defined_after_line_end(path) is None
        for language, translations in at.value.items()
        if language in languages and isinstance(translations, dict)
        for key, path in translations.items()
        if key in images
    )


def _generated_media_locale_address(value):
    """Only the first physical locale record supplies the worker-facing media address."""
    if not isinstance(value, str) or "\x00" in value or _key_defined_after_line_end(value) is not None:
        return None
    return (_hq_spelled(value).split("\r", 1)[0].rstrip(CORE_LINE_END_TRIMMED)
            .replace("\\#", "#").replace("\\n", "\n"))


def _requested_by_an_ordinary_carrier(at, path):
    """Whether the full build keeps a mapped path: an ordinary carrier or a logo requests it.
    HQ's build prunes every other key (`ApplicationMediaMixin.remove_unused_mappings`)."""
    raw = at.app.doc
    ordinary = json.dumps({key: value for key, value in raw.items()
                           if key not in ("translations", "multimedia_map", "_attachments")})
    return path in ordinary or any(
        path in etree.tostring(form.root, encoding="unicode") for form in at.app.forms.values()
    )


def _generated_navigation_address(use, locale_role, media_role, accepts, *, allow_mapped=False):
    at = _json(use)
    if at is None or at.key != "translations" or not isinstance(at.value, dict):
        return None
    document = at.app.doc
    ordered_languages = document.get("langs") or []
    languages = set(ordered_languages)
    navigation = {}
    for menu_index, menu in enumerate(document.get("modules") or []):
        if not isinstance(menu, dict):
            continue
        navigation[f"modules.m{menu_index}.{locale_role}"] = menu
        for property_name, prefix in (("case_list", "case_lists"), ("case_list_form", "case_list_form")):
            carrier = menu.get(property_name)
            if not isinstance(carrier, dict):
                continue
            visible = (carrier.get("show") is True if property_name == "case_list"
                       else bool(carrier.get("form_id")) and menu.get("put_in_root") is not True)
            if visible:
                navigation[f"{prefix}.m{menu_index}.{locale_role}"] = carrier
        for form_index, form in enumerate(menu.get("forms") or []):
            if isinstance(form, dict):
                navigation[f"forms.m{menu_index}f{form_index}.{locale_role}"] = form
    for code, translations in at.value.items():
        if code not in languages or not isinstance(translations, dict):
            continue
        for key, value in translations.items():
            carrier = navigation.get(key)
            if carrier is None or not isinstance(value, str) or not value:
                continue
            address = _generated_media_locale_address(value)
            if address is None or not accepts(address):
                continue
            mapped = (document.get("multimedia_map") or {}).keys()
            if not allow_mapped and any(
                path in mapped and _requested_by_an_ordinary_carrier(at, path) for path in {address, value}
            ):
                continue
            ordinary = carrier.get(media_role)
            shared = carrier.get(f"use_default_{'image' if locale_role == 'icon' else 'audio'}_for_all")
            active = ordered_languages[:1] if shared else ordered_languages
            effective = active[0] if shared and active else code
            if isinstance(ordinary, dict) and any(ordinary.get(lang) for lang in active) and value != ordinary.get(effective):
                return True
    return False

def generated_navigation_audio_without_local_reference(use, manifest):
    """A navigation locale supplies a saved address instead of an installed file."""
    return _generated_navigation_address(
        use, "audio", "media_audio",
        lambda value: not value.startswith("./") and not value.lower().startswith("jr://file/")
        and not re.match(r"^jr://(?:asset|archive|media)/", value),
    )


def generated_relative_navigation_audio_address(use, manifest):
    return _generated_navigation_address(use, "audio", "media_audio", lambda value: value.startswith("./"))


def _navigation_network_address(value):
    return bool(re.fullmatch(r"https?://[^\s/?#\x00]+(?:[/?#][^\r\n\x00]*)?", value, flags=re.IGNORECASE))


def generated_navigation_icon_address(use, manifest):
    """Android's network factory reads HTTP and HTTPS schemes case-insensitively."""
    return _generated_navigation_address(
        use, "icon", "media_image",
        _navigation_network_address,
    )


def generated_relative_navigation_icon_address(use, manifest):
    return _generated_navigation_address(
        use, "icon", "media_image",
        lambda value: value.startswith("./") and not any(ch in value for ch in ("\x00", "\r")),
    )


def generated_unresolved_navigation_icon_address(use, manifest):
    """An effective generated icon value which neither a file nor a network address supplies."""
    return _generated_navigation_address(
        use, "icon", "media_image",
        lambda value: not any(ch in value for ch in ("\x00", "\r"))
        and re.match(r"^(?:\./|https?://|jr://(?:asset|archive|file|media)/)", value, re.IGNORECASE) is None,
    )


def generated_navigation_local_address_without_file(use, manifest):
    """An active locale selects a local address absent from the full package."""
    at = _json(use)
    if at is None:
        return None
    raw = at.app.doc
    # Document state and all captured authoring XML must lack any ordinary reference.
    # This secondary class also covers aliased media or non-module navigation.
    ordinary = json.dumps({key: value for key, value in raw.items()
                           if key not in ("translations", "multimedia_map", "_attachments")})
    if any(form.get("doc_type") != "ShadowForm" and form.get("unique_id") not in at.app.forms
           for module in raw.get("modules") or [] if isinstance(module, dict)
           for form in module.get("forms", ()) if isinstance(form, dict)):
        return None
    forms = [etree.tostring(form.root, encoding="unicode") for form in at.app.forms.values()]

    def absent(value):
        return (value.startswith("jr://file/") and len(value) > len("jr://file/")
                and not any(ch in value for ch in ("\x00", "\r", "\n"))
                and value not in ordinary and not any(value in form for form in forms))

    return _generated_navigation_address(use, "icon", "media_image", absent, allow_mapped=True) or _generated_navigation_address(
        use, "audio", "media_audio", absent, allow_mapped=True,
    )


def generated_menu_icon_without_mapping(use, manifest):
    """A real module icon locale whose local file is not mapped in the app."""
    return _generated_menu_icon_with_no_package_file(use, mapped=False)


def generated_menu_icon_only_in_media_map(use, manifest):
    """The full release prunes this real mapped icon because no app or form requests its path."""
    return _generated_menu_icon_with_no_package_file(use, mapped=True)


def generated_menu_audio_only_in_media_map(use, manifest):
    """The menu reads the translated recording but no ordinary content packs it."""
    at = _json(use)
    if at is None or at.key != "translations" or not isinstance(at.value, dict):
        return None
    raw = at.app.doc
    languages = raw.get("langs")
    modules = raw.get("modules")
    media_map = raw.get("multimedia_map") or {}
    if not isinstance(languages, list) or not isinstance(modules, list) or not isinstance(media_map, dict):
        return None
    carriers = None
    unclear = False
    for index, module in enumerate(modules):
        if not isinstance(module, dict) or module.get("doc_type") != "Module":
            continue
        ordinary = module.get("media_audio") or {}
        if not isinstance(ordinary, dict) or not any(ordinary.get(lang) for lang in languages):
            continue
        for language in languages:
            table = at.value.get(language)
            path = table.get(f"modules.m{index}.audio") if isinstance(table, dict) else None
            if not isinstance(path, str) or not re.fullmatch(
                r"jr://file/commcare/audio/[A-Za-z0-9_][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_][A-Za-z0-9_.-]*)*", path,
            ):
                continue
            mapped = media_map.get(path)
            if (
                isinstance(mapped, dict) and mapped.get("media_type") == "CommCareAudio"
                and isinstance(mapped.get("multimedia_id"), str)
                and re.fullmatch(r"[A-Za-z0-9_-]+", mapped["multimedia_id"])
            ):
                if carriers is None:
                    carriers = json.dumps({key: value for key, value in raw.items()
                                           if key not in ("translations", "multimedia_map", "_attachments")})
                if path in carriers:
                    continue
                if any(form.get("doc_type") != "ShadowForm" and form.get("unique_id") not in at.app.forms
                       for module in modules if isinstance(module, dict)
                       for form in module.get("forms", ()) if isinstance(form, dict)):
                    unclear = True
                    continue
                if not any(path in etree.tostring(form.root, encoding="unicode") for form in at.app.forms.values()):
                    return True
    return None if unclear else False


def generated_menu_icon_outside_installation_languages(use, manifest):
    """A single-language named release uses a translated icon whose only carrier is an excluded basic form tile."""
    return _generated_menu_icon_with_no_package_file(use, mapped=True, profile_only=True)


def generated_menu_audio_outside_installation_languages(use, manifest):
    """HQ's named package omits a foreign form's recording."""
    at = _json(use)
    if at is None or at.key != "translations" or not isinstance(at.value, dict):
        return None
    document = at.app.doc
    codes = document.get("langs") or []
    profiles = document.get("build_profiles") or {}
    media = document.get("multimedia_map") or {}
    if not isinstance(codes, list) or not isinstance(profiles, dict) or not isinstance(media, dict):
        return None
    installed_languages = [
        profile["langs"] for profile in profiles.values()
        if isinstance(profile, dict) and isinstance(profile.get("langs"), list)
        and not profile.get("practice_mobile_worker_id")
    ]
    modules = document.get("modules") or []
    for index, menu in enumerate(modules):
        if not isinstance(menu, dict) or menu.get("doc_type") != "Module" or menu.get("use_default_audio_for_all") is True:
            continue
        audio = menu.get("media_audio") or {}
        if not isinstance(audio, dict):
            continue
        for code in codes:
            relevant_profiles = [langs for langs in installed_languages if code in langs]
            if not relevant_profiles:
                continue
            table = at.value.get(code)
            path = table.get(f"modules.m{index}.audio") if isinstance(table, dict) else None
            if not audio.get(code) or not isinstance(path, str) or not re.fullmatch(
                r"jr://file/commcare/audio/[A-Za-z0-9_][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_][A-Za-z0-9_.-]*)*", path,
            ):
                continue
            mapped = media.get(path)
            if not isinstance(mapped, dict) or mapped.get("media_type") != "CommCareAudio" or not isinstance(mapped.get("multimedia_id"), str) or not re.fullmatch(r"[A-Za-z0-9_-]+", mapped["multimedia_id"]):
                continue
            if any(form.get("doc_type") != "ShadowForm" and form.get("unique_id") not in at.app.forms
                   for module in modules if isinstance(module, dict)
                   for form in module.get("forms", ()) if isinstance(form, dict)):
                return None
            if any(_only_foreign_form_media(at.app, code, codes, path, key="media_audio", installed=langs)
                   for langs in relevant_profiles):
                return True
    return False


def _only_foreign_form_media(app, code, codes, path, key="media_image", installed=None):
    """Conservatively subtract the ordinary form tiles that HQ demonstrably omits."""
    body = app.doc
    installed = [code] if installed is None else installed
    if any(path in json.dumps(value) for key, value in body.items()
           if key not in ("translations", "multimedia_map", "_attachments", "modules")):
        return False
    foreign = False
    for module in body.get("modules", ()):
        if not isinstance(module, dict) or not isinstance(module.get("forms"), list):
            return False
        if any(path in json.dumps(value) for key, value in module.items() if key != "forms"):
            return False
        for form in module["forms"]:
            if not isinstance(form, dict):
                return False
            if any(path in json.dumps(value) for field, value in form.items() if field != key):
                return False
            files = form.get(key)
            if path not in json.dumps(files):
                continue
            if (module.get("doc_type") != "Module" or form.get("doc_type") != "Form"
                    or form.get(f"use_default_{key.removeprefix('media_')}_for_all") is True or not isinstance(files, dict)):
                return False
            for language, value in files.items():
                if path not in json.dumps(value):
                    continue
                if value != path or language in installed or language not in codes:
                    return False
                foreign = True
    return foreign and not any(
        path in "".join(form.root.itertext()) or
        any(path in value for node in form.root.iter() for value in node.attrib.values())
        for form in app.forms.values()
    )


def _generated_menu_icon_with_no_package_file(use, *, mapped, profile_only=False):
    at = _json(use)
    if at is None or at.key != "translations" or not isinstance(at.value, dict):
        return None
    app = at.app.doc
    codes = app.get("langs") or []
    if not isinstance(codes, list) or not codes:
        return None
    media_map = app.get("multimedia_map") or {}
    if not isinstance(media_map, dict):
        return None
    modules = app.get("modules") or []
    possible_carriers = None
    uncertain = False
    for index, module in enumerate(modules):
        if not isinstance(module, dict) or module.get("doc_type") != "Module":
            continue
        icons = module.get("media_image") or {}
        if not isinstance(icons, dict):
            continue
        same_for_all = module.get("use_default_image_for_all") is True
        if not any(isinstance(path, str) and path for code, path in icons.items() if code in codes):
            continue
        if same_for_all and not icons.get(codes[0]):
            continue
        for code in codes:
            table = at.value.get(code)
            if not isinstance(table, dict):
                continue
            path = _generated_media_locale_address(table.get(f"modules.m{index}.icon"))
            if (
                not isinstance(path, str) or path == icons.get(codes[0] if same_for_all else code)
                or not re.fullmatch(r"jr://file/commcare/image/[A-Za-z0-9_][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_][A-Za-z0-9_.-]*)*", path)
            ):
                continue
            if mapped:
                item = media_map.get(path)
                if (
                    not isinstance(item, dict) or item.get("media_type") != "CommCareImage"
                    or not isinstance(item.get("multimedia_id"), str)
                    or not re.fullmatch(r"[A-Za-z0-9_-]+", item["multimedia_id"])
                ):
                    continue
                if any(form.get("doc_type") != "ShadowForm" and form.get("unique_id") not in at.app.forms
                       for module in modules if isinstance(module, dict)
                       for form in module.get("forms", ()) if isinstance(form, dict)):
                    return None
            elif path in media_map:
                continue
            if profile_only:
                profiles = app.get("build_profiles")
                if (not same_for_all and isinstance(icons.get(code), str) and icons[code]
                        and isinstance(profiles, dict) and any(
                            isinstance(profile, dict) and profile.get("langs") == [code]
                            and not profile.get("practice_mobile_worker_id")
                            for profile in profiles.values()
                        ) and _only_foreign_form_media(at.app, code, codes, path)):
                    return True
                continue
            # Leave a source with another possible carrier to its own check.
            if possible_carriers is None:
                raw = {key: value for key, value in app.items()
                       if key not in ("translations", "multimedia_map", "_attachments")}
                possible_carriers = [json.dumps(raw if mapped else modules)]
                for form in at.app.forms.values():
                    possible_carriers.append("".join(form.root.itertext()))
                    possible_carriers.extend(value for node in form.root.iter() for value in node.attrib.values())
            if any(path in carrier for carrier in possible_carriers):
                uncertain = True
                continue
            return True
    return None if uncertain else False


def path_not_from_uploader(use, manifest):
    """``application-and-settings/logo-refs-slot-path-other-than-the-uploader-s-…``: a logo slot HQ's uploader
    did not write: an entry that is no object or holds no ``m_id``, which the uploader always stores
    (``ProcessLogoFileUploadView.process_upload`` stores ``CommCareMultimedia.get_media_info``), or whose path
    is not the one the uploader writes (``ProcessLogoFileUploadView.form_path``:
    ``jr://file/commcare/logo/data/<slot><ext>``)."""
    at = _json(use)
    if at is None:
        return None
    for slot, ref in (at.app.doc.get("logo_refs") or {}).items():
        if not isinstance(ref, dict):
            return True
        media_id = ref.get("m_id")
        if not isinstance(media_id, str) or not media_id:
            return True
        path = ref.get("path")
        prefix = f"jr://file/commcare/logo/data/{slot}"
        if not isinstance(path, str) or not path.startswith(prefix):
            return True
        rest = path[len(prefix) :]
        if rest and (not rest.startswith(".") or "/" in rest):
            return True
    return False


# The custom profile property Nova's row holds (application-and-settings/profile-custom-properties-cc-index-…).
HELD_CUSTOM_PROPERTIES = frozenset({"cc-index-case-search-results"})


def custom_property_other(use, manifest):
    """``application-and-settings/profile-custom-properties-any-other-entry-…``: a custom profile property
    other than the one Nova derives."""
    at = _json(use)
    if at is None:
        return None
    custom = ((at.app.doc.get("profile") or {}).get("custom_properties")) or {}
    return any(name not in HELD_CUSTOM_PROPERTIES for name in custom)


def sense_or_review_entry_mode(use, manifest):
    """``application-and-settings/profile-features-sense-true-or-…``: ``profile.features.sense`` =
    ``'true'``, or ``profile.properties.cc-entry-mode`` = ``'cc-entry-review'``."""
    at = _json(use)
    if at is None:
        return None
    profile = at.app.doc.get("profile") or {}
    return (profile.get("features") or {}).get("sense") == "true" or (profile.get("properties") or {}).get(
        "cc-entry-mode"
    ) == "cc-entry-review"


def child_menu_separated_from_its_parent(use, manifest):
    """A child menu outside the stored run after its parent.

    Stock parent-setting saves can create this order without the legacy toggle.
    """
    at = _json(use)
    if at is None:
        return None
    modules = at.app.modules
    index = {module.get("unique_id"): position for position, module in enumerate(modules)}
    for position, module in enumerate(modules):
        parent = module.get("root_module_id")
        if not parent or parent not in index:
            continue
        start = index[parent]
        if start > position:
            return True
        if any(between.get("root_module_id") != parent for between in modules[start + 1 : position]):
            return True
    return False


def _computed_session_reads(text, instances):
    """The session data ids a computed datum's function reads, by Core's parse of it (``core_xpath_tree``): a path
    from the session instance through ``session/data/<id>``, and a selected cases instance (an instance datum's
    own id, ``CommCareInstanceInitializer.setupSelectedEntitiesInstance``); None where the text does not parse."""
    parsed = core_xpath_tree(text)
    if parsed is None:
        return None
    reads, pending = set(), [parsed]
    while pending:
        node = pending.pop()
        if not isinstance(node, tuple):
            continue
        pending.extend(node)
        if len(node) != 4 or node[0] != "path" or not isinstance(node[2], tuple):
            continue
        match node[2]:
            case ("call", "instance", (("str", identity),)):
                src = instances.get(identity) or ""
                names = [step[2] for step in node[3] if isinstance(step, tuple) and step[:2] == ("step", "child")]
                if src == "jr://instance/session" and names[:2] == ["session", "data"] and len(names) > 2:
                    reads.add(names[2])
                elif src.startswith("jr://instance/selected-entities"):
                    reads.add(identity)
    return reads


def _computed_reads(holder):
    """Each computed datum of an entry, by id: its function and the ids it reads (None where they do not parse)."""
    instances = {
        child.get("id"): child.get("src") for child in _children(holder) if _local(child) == "instance"
    }
    return {
        datum_id: (datum.get("function"), _computed_session_reads(datum.get("function"), instances))
        for datum_id, datum in _session_ids(holder)
        if _local(datum) == "datum" and datum.get("function")
    }


def _menu_held(root, menu_id, seen=frozenset()):
    """The ids the session holds once a menu's items show (``_menu_supplied``), where Core stops at an agreed
    computed datum that reads an id the session does not hold, since computing it there throws. None where a
    function does not parse."""
    if menu_id == "root":
        return []
    holders = _entries_under(root, menu_id)
    if not holders or menu_id in seen:
        return []
    bases = []
    for menu in _children(root):
        if _local(menu) == "menu" and menu.get("id") == menu_id:
            base = _menu_held(root, menu.get("root") or "root", seen | {menu_id})
            if base is None:
                return None
            bases.append(base)
    collected = [datum_id for datum_id in bases[0] if all(datum_id in base for base in bases[1:])] if bases else []
    lists = [([datum_id for datum_id, _ in _session_ids(holder)], _computed_reads(holder)) for holder in holders]
    while True:
        firsts = {next((datum_id for datum_id in ids if datum_id not in collected), None) for ids, _ in lists}
        if len(firsts) != 1 or None in firsts:
            return collected
        first = firsts.pop()
        for _, computed in lists:
            if first in computed:
                reads = computed[first][1]
                if reads is None:
                    return None
                if not reads <= set(collected):
                    return collected
        collected.append(first)


def _grouped_root_child_unread(root, position, children):
    """Whether an entry of a child menu (``children``, module positions) carries the root's (``position``) first
    form's computed datum and reaches it before the session holds what it reads: walked as Core walks it, from what
    the session holds once each menu listing the entry shows its items (``_menu_held``) through the entry's own
    datums in order. None where a function does not parse."""
    first = next(
        (holder for holder in _children(root)
         if _local(holder) == "entry" and _command_id(holder) == f"m{position}-f0"),
        None,
    )
    if first is None:
        return False
    carried = {
        (datum_id, function): reads
        for datum_id, (function, reads) in _computed_reads(first).items()
    }
    if any(reads is None for reads in carried.values()):
        return None
    carried = {key: reads for key, reads in carried.items() if reads}
    if not carried:
        return False
    undecided = False
    for holder in _children(root):
        command = _command_id(holder) or ""
        if _local(holder) not in ("entry", "remote-request") or not any(
            command.startswith(f"m{child}-") for child in children
        ):
            continue
        computed = _computed_reads(holder)
        for menu in _children(root):
            if _local(menu) != "menu" or not any(
                _local(child) == "command" and child.get("id") == command for child in _children(menu)
            ):
                continue
            held = _menu_held(root, menu.get("root") or "root")
            if held is None:
                undecided = True
                continue
            collected = set(held)
            for datum_id, _ in _session_ids(holder):
                if datum_id in collected:
                    continue
                function = computed.get(datum_id, (None, None))[0]
                reads = carried.get((datum_id, function))
                if reads is not None:
                    if not reads <= collected:
                        return True
                    break
                collected.add(datum_id)
    return None if undecided else False


def child_menu_reading_an_unchosen_grouped_root_case(use, manifest):
    """``menus-and-case-lists/child-menu-reading-a-grouped-root-case-its-root-never-asks-for``: a module whose case
    list groups its tiles (the use, its ``index_identifier``) with a child menu (``root_module_id``) whose entry
    computes the group of parents HQ's build carries from the module's first form
    (``entries.py::EntriesHelper.add_parent_datums``, ``get_extra_case_id_datums``) before the session holds the
    case or cases it reads, judged in each suite built beside the app (``_grouped_root_child_unread``); None where
    no suite is at hand or a function does not parse."""
    at = _json(use)
    if at is None:
        return None
    module = at.nearest(*MODULES)
    detail, pair = at.nearest("Detail"), at.nearest("DetailPair")
    if module is None or detail is None or pair is None or pair.get("short") is not detail:
        return False
    modules = at.app.modules
    position = next((index for index, one in enumerate(modules) if one is module), None)
    unique_id = module.get("unique_id")
    if position is None or not unique_id:
        return None
    children = [index for index, one in enumerate(modules) if one.get("root_module_id") == unique_id]
    if not children:
        return False
    suites = _app_suites(at.app)
    if not suites:
        return None
    verdicts = {_grouped_root_child_unread(suite.root, position, children) for suite in suites}
    if True in verdicts:
        return True
    return None if None in verdicts else False


def missing_module_id(use, manifest):
    """``menus-and-case-lists/module-unique-id-missing``: a module with no ``unique_id``."""
    return _scope_reader(MODULES, lambda at, module: not module.get("unique_id"))(use, manifest)


RESERVED_CASE_TYPES = frozenset({"commcare-user", "user-owner-mapping-case"})


def reserved_word_on_a_basic_module(use, manifest):
    """``menus-and-case-lists/case-type-commcare-user-or-user-owner-mapping-case-on-a-basic``: a basic module
    whose case type is one the menu settings page marks reserved."""
    at = _json(use)
    if at is None:
        return None
    module = at.nearest(*MODULES)
    if module is None:
        return None
    basic = (module.get("doc_type") or "Module") == "Module"
    return basic and module.get("case_type") in RESERVED_CASE_TYPES


# What the menu settings page admits as a case type (`app_manager.js::valueIncludeInvalidCharacters`, the
# browser's ASCII `^[\w-]*$`, after the page turns each space into `_`).
MENU_PAGE_CASE_TYPE = re.compile(r"[A-Za-z0-9_-]+")


def case_type_outside_the_menu_page(use, manifest):
    """``menus-and-case-lists/case-type-outside-the-menu-page-s-grammar``: a module whose case type is not empty and
    holds a character the menu settings page marks an error, though the server's check admits any Unicode word
    character (``util.py::is_valid_case_type``)."""
    at = _json(use)
    if at is None:
        return None
    module = at.nearest(*MODULES)
    if module is None:
        return None
    case_type = module.get("case_type") or ""
    return bool(case_type) and MENU_PAGE_CASE_TYPE.fullmatch(case_type) is None


def _slugify(value):
    """Django's ``slugify`` (``django/utils/text.py``, ``allow_unicode=False``), which HQ checks an endpoint id
    against (``views/utils.py::get_cleaned_session_endpoint_id``)."""
    value = unicodedata.normalize("NFKD", str(value)).encode("ascii", "ignore").decode("ascii")
    value = re.sub(r"[^\w\s-]", "", value.lower())
    return re.sub(r"[-\s]+", "-", value).strip("-_")


ENDPOINT_SLOTS = ("session_endpoint_id", "case_list_session_endpoint_id")


def not_a_slugify_fixed_point(use, manifest):
    """``menus-and-case-lists/module-or-mirror-form-endpoint-id-that-is-not-a-slugify-fixed``: a module's
    endpoint id that Django's ``slugify`` changes (a shadow menu's own ids are the next row's)."""
    at = _json(use)
    if at is None:
        return None
    module = at.nearest(*MODULES)
    if module is None or at.key not in ENDPOINT_SLOTS:
        return None
    value = module.get(at.key)
    return bool(value) and _slugify(value) != value


def not_a_slug_or_duplicated(use, manifest):
    """``forms-and-case-writes/session-endpoint-id-not-a-slug-fixed-point-or-duplicated``: a form's endpoint
    id that ``slugify`` changes, or that another module, form or mirror form also has
    (``views/utils.py::_duplicate_endpoint_ids``)."""
    at = _json(use)
    if at is None:
        return None
    form = at.nearest(*FORMS)
    if form is None:
        return None
    value = form.get("session_endpoint_id")
    if not value:
        return False
    if _slugify(value) != value:
        return True
    return _endpoint_ids(at.app).count(value) > 1


def _endpoint_ids(app):
    """Every endpoint id the app's modules, case lists, forms and mirror forms hold."""
    return app.endpoint_ids


def _gather_endpoint_ids(app):
    """Every endpoint id the app's modules, case lists, forms and mirror forms hold (``App.endpoint_ids``)."""
    found = []
    for module in app.modules:
        for slot in ENDPOINT_SLOTS:
            if module.get(slot):
                found.append(module[slot])
        for endpoint in module.get("form_session_endpoints") or []:
            if isinstance(endpoint, dict) and endpoint.get("session_endpoint_id"):
                found.append(endpoint["session_endpoint_id"])
        for form in _forms(module):
            if form.get("session_endpoint_id"):
                found.append(form["session_endpoint_id"])
    return found


def shared_with_another_endpoint(use, manifest):
    """``menus-and-case-lists/two-endpoints-sharing-an-id-…``: an endpoint id another module, case list, form
    or mirror form also has; in a suite, an ``<endpoint>`` id another endpoint also has (Core keys
    endpoints by id, ``SuiteParser``)."""
    at = use.at
    if isinstance(at, XmlAt) and at.document.kind == "runtime":
        if _local(at.element) != "endpoint":
            return False
        ids = [
            endpoint.get("id")
            for endpoint in at.document.root.iter()
            if isinstance(endpoint.tag, str) and _local(endpoint) == "endpoint"
        ]
        return ids.count(at.element.get("id")) > 1
    at = _json(use)
    if at is None:
        return None
    owner = at.owner
    value = owner.get(at.key) if at.key is not None else None
    if not value:
        return False
    return _endpoint_ids(at.app).count(value) > 1


def _load_target(app, module, load):
    """The menu whose case list an advanced form's load lists cases from, by HQ's build
    (``suite_xml/sections/entries.py::get_datum_meta_assertions_advanced``, its ``get_target_module``): the menu its
    ``details_module`` names (the form's own where it names that), else the form's own menu where the load's case
    type is that menu's, else the first menu of the load's case type; None where none is."""
    named = load.get("details_module")
    if named:
        return module if named == module.get("unique_id") else app.modules_by_id.get(named)
    case_type = load.get("case_type")
    if case_type == module.get("case_type"):
        return module
    return next((each for each in app.modules if each.get("case_type") == case_type), None)


def auto_select_on_a_load_target(use, manifest):
    """``menus-and-case-lists/auto-select-case-true-on-a-basic-module-an-advanced-form-s-load``: a basic menu's
    ``auto_select_case: true`` where an advanced form's load lists its cases from that menu's case list
    (``_load_target``), so HQ's build writes the load's datum ``autoselect`` (``get_manual_datum``). Only a load
    that chooses its case does: one that selects its case itself (``auto_select`` with a mode) or chooses it from a
    lookup table (``load_case_from_fixture``) takes another branch. Every other basic menu's is the inert class
    beside it. A suite's datum does not say which menu set it (None)."""
    at = _json(use)
    if at is None:
        return None
    menu = at.nearest(*MODULES)
    if menu is None or menu.get("doc_type", "Module") != "Module" or menu.get("auto_select_case") is not True:
        return False
    for module in at.app.modules:
        if module.get("doc_type") != "AdvancedModule":
            continue
        for form in _forms(module):
            loads, _ = _advanced_lists(form)
            for load in loads:
                if ((load.get("auto_select") or {}).get("mode")) or _from_fixture(load):
                    continue
                if _load_target(at.app, module, load) is menu:
                    return True
    return False


def task_list_shown(use, manifest):
    """``menus-and-case-lists/module-task-list-show-true``: ``Module.task_list.show: true``."""
    at = _json(use)
    if at is None:
        return None
    module = at.nearest(*MODULES)
    return None if module is None else bool((module.get("task_list") or {}).get("show"))


def shown_on_a_shadow_module(use, manifest):
    """``menus-and-case-lists/shadowmodule-case-list-show-true``: ``ShadowModule.case_list.show: true``."""
    at = _json(use)
    if at is None:
        return None
    module = at.nearest(*MODULES)
    if module is None:
        return None
    return module.get("doc_type") == "ShadowModule" and bool((module.get("case_list") or {}).get("show"))


def _puts_off_the_menu(text):
    """Whether a menu's display condition is ``false()``, or ``false() and <rest>``: the condition Nova's reader
    reads as the menu off the menu (``reader/menus/modules.ts``: ``match-none``, or an ``and`` whose first clause
    is), read over Core's tokens of it. ``and`` binds tighter than ``or``, so an ``or`` outside every bracket makes
    the whole an ``or``. None where Core's lexer does not read the text."""
    if not isinstance(text, str):
        return False
    found = xpath_tokens(text)
    if found is None:
        return None
    kinds = [token.kind for token in found]
    if kinds[:3] != ["QNAME", "LPAREN", "RPAREN"] or found[0].text != "false":
        return False
    if len(kinds) == 3:
        return True
    if kinds[3] != "AND":
        return False
    depth = 0
    for kind in kinds[4:]:
        if kind in ("LPAREN", "LBRACK"):
            depth += 1
        elif kind in ("RPAREN", "RBRACK"):
            depth -= 1
        elif kind == "OR" and depth == 0:
            return False
    return True


# Nova's after-submit destination of each workflow word (``reader/menus/afterSubmit.ts``: ``WORDS``, and
# ``FALLBACK_WORDS`` for the fallback, which holds no ``default``).
WORKFLOW_DESTINATIONS = {
    "default": "app_home",
    "root": "firstMenu",
    "module": "module",
    "parent_module": "parentMenu",
    "previous_screen": "previous",
}


def _folded_forms(app):
    """Each form a host's case list offers after a search finds nothing, with that host: the form of a hidden menu
    Nova's reader folds into the host (``reader/menus/registration.ts::fold``), read beside the host's own forms.
    Such a ``case_list_form`` carries the relevancy that offers it only then; one offered always names a form in a
    menu of its own."""
    folded = {}
    for host in app.modules:
        offer = host.get("case_list_form")
        if not isinstance(offer, dict) or not offer.get("form_id") or not offer.get("relevancy_expression"):
            continue
        form = app.forms_by_id.get(offer["form_id"])
        if form is not None and app.module_of(form) is not host:
            folded[id(form)] = host
    return folded


def _offered_when_shown(app, module, destination, folded):
    """Whether Nova offers ``destination`` to a form of ``module`` once the menu off the menu is shown: whether no
    other reason withholds it (``lib/domain/postSubmit.ts::WITHHELD_BY``). None where only
    ``menu-opens-with-first-menu-case`` could, which reads every form the first menu lists."""
    root = app.root(module)
    root_several = root is not None and _multi_select(root)
    if destination == "module":
        own = [form for form in _forms(module) if id(form) not in folded]
        bare = not own and bool((module.get("case_list") or {}).get("show"))
        if root_several or bare or module.get("put_in_root"):
            return False
        return None if root is not None and root.get("put_in_root") else True
    if destination == "previous":
        on_first_menu = bool(module.get("put_in_root")) and (root is None or bool(root.get("put_in_root")))
        return not (_multi_select(module) or root_several or _inline_search(module) or on_first_menu)
    if destination == "parentMenu":
        return root is not None and not root_several and not root.get("put_in_root")
    return False


def _opens_off_the_menu(app, hidden):
    """Whether something opens the menu ``hidden``, which its display condition puts off the menu
    (``reader/menus/modules.ts::opensOffTheMenu``): an entry point of its own or of its case list, an after-submit
    link whose target is the menu, or a form's return, its workflow or its fallback, that the menu's being off the
    menu leaves unoffered and that would be offered with it shown: the return to the menu from one of its forms
    (``module``, ``previous_screen``), or from a form of a child menu to its parent (``parent_module``). True, False,
    or None where the export alone does not say."""
    if any(hidden.get(slot) for slot in ENDPOINT_SLOTS):
        return True
    folded = _folded_forms(app)
    unsure = False
    for module in app.modules:
        for form in _forms(module):
            menu = folded.get(id(form), module)
            linked = form.get("post_form_workflow") == "form" and bool(form.get("form_links"))
            for link in (form.get("form_links") or []) if linked else []:
                link = link or {}
                if not link.get("form_id") and link.get("module_unique_id") == hidden.get("unique_id"):
                    return True
            words = [form.get("post_form_workflow_fallback")] if linked else [form.get("post_form_workflow")]
            for word in words:
                destination = WORKFLOW_DESTINATIONS.get(word or "default")
                if destination in ("module", "previous"):
                    held_back = menu is hidden
                elif destination == "parentMenu":
                    held_back = app.root(menu) is hidden
                else:
                    held_back = False
                if not held_back:
                    continue
                offered = _offered_when_shown(app, menu, destination, folded)
                if offered:
                    return True
                unsure = unsure or offered is None
    return None if unsure else False


def _frames_ending_in(root, menu_id):
    """Whether a suite's stack frame (a ``<create>`` or ``<push>``, an entry's or an endpoint's) ends with the
    command of the menu ``menu_id`` or of its case list (``m<n>-case-list``), which opens that menu's screen. None
    where a frame's last command names its value other than as one literal."""
    unsure = False
    for frame in root.iter():
        if not isinstance(frame.tag, str) or _local(frame) not in ("create", "push"):
            continue
        commands = [child for child in _children(frame) if _local(child) == "command"]
        if not commands:
            continue
        found = xpath_tokens(commands[-1].get("value") or "")
        if found is None or len(found) != 1 or found[0].kind != "STR":
            unsure = True
            continue
        if found[0].text[1:-1] in (menu_id, f"{menu_id}-case-list"):
            return True
    return None if unsure else False


def filter_off_the_menu_on_a_destination(use, manifest):
    """``menus-and-case-lists/module-filter-false-on-a-menu-something-opens``: a menu whose display condition puts it
    off the menu (``_puts_off_the_menu``) while something opens it (``_opens_off_the_menu``): Android opens it as a
    screen that lists nothing, and Web Apps lands on the app's first screen. A hidden menu a host's case list folds
    in is never read as off the menu. In a suite, a ``<menu>`` that holds its id alone is opened where a stack frame
    ends with its command (``_frames_ending_in``); one whose id another ``<menu>`` shares (a menu whose forms show in
    the menu above writes its parent's) names that screen, not its own, and the same condition's use in the app JSON
    is the one judged."""
    at = use.at
    if isinstance(at, XmlAt) and at.document.kind == "runtime":
        if _local(at.element) != "menu" or at.attribute != "relevant":
            return False
        hides = _puts_off_the_menu(at.element.get("relevant"))
        if not hides:
            return hides
        menu_id = at.element.get("id")
        if menu_id is None:
            return None
        menus = [
            element
            for element in at.document.root.iter()
            if isinstance(element.tag, str) and _local(element) == "menu" and element.get("id") == menu_id
        ]
        return False if len(menus) > 1 else _frames_ending_in(at.document.root, menu_id)
    at = _json(use)
    if at is None:
        return None
    module = at.nearest(*MODULES)
    if module is None:
        return None
    hides = _puts_off_the_menu(module.get("module_filter"))
    if not hides:
        return hides
    folded = _folded_forms(at.app)
    if any(id(form) in folded for form in _forms(module)):
        return False
    return _opens_off_the_menu(at.app, module)


# Forms and case writes -----------------------------------------------------------------


def _form(use):
    at = _json(use)
    if at is None:
        return None, None
    return at, at.nearest(*FORMS)


# The kind each form class fixes as its ``form_type`` default (``models/forms.py::Form``, ``AdvancedForm``,
# ``ShadowForm``).
FORM_TYPES = {"Form": "module_form", "AdvancedForm": "advanced_form", "ShadowForm": "shadow_form"}


def form_type_of_another_kind(use, manifest):
    """``forms-and-case-writes/form-type-other-than-the-form-s-own-kind``: a form whose ``form_type`` is not the kind
    its class fixes, which no page writes and by which HQ's build chooses the form's session values and after-submit
    frames (``reader/structure.ts::readFormKeys`` refuses every value but the class's default)."""
    at = _json(use)
    if at is None:
        return None
    for cls, value in reversed(at.scope):
        if cls in FORM_TYPES:
            return "form_type" in value and value["form_type"] != FORM_TYPES[cls]
    return None


def referral(use, manifest):
    """``forms-and-case-writes/form-requires-referral``: ``requires: referral``."""
    at, form = _form(use)
    return None if form is None else _requires(form) == "referral"


def child_cases_without_open(use, manifest):
    """``forms-and-case-writes/form-requires-none-with-child-cases-but-no-open``: a ``requires: none`` form with
    an active child case and no active open."""
    at, form = _form(use)
    if form is None:
        return None
    if not _in_actions(at, form, "subcases", "open_case"):
        return False
    return (
        _requires(form) == "none"
        and any(_active(subcase) for subcase in _subcases(form))
        and not _active(_actions(form).get("open_case"))
    )


def subcase_never(use, manifest):
    """``forms-and-case-writes/subcases-condition-never``: a child case whose condition is ``never``."""
    at, form = _form(use)
    if form is None:
        return None
    if not _in_actions(at, form, "subcases"):
        return False
    subcase = at.nearest("OpenSubCaseAction")
    subcases = [subcase] if subcase is not None else _subcases(form)
    return any(_condition(each) == "never" for each in subcases)


def _subcase_reader(test):
    def reader(use, manifest):
        at, form = _form(use)
        if form is None:
            return None
        if not _in_actions(at, form, "subcases"):
            return False
        subcase = at.nearest("OpenSubCaseAction")
        subcases = [subcase] if subcase is not None else _subcases(form)
        return any(test(form, each) for each in subcases)

    return reader


def _named_basic_index(subcase):
    name = subcase.get("reference_id")
    return isinstance(name, str) and name not in ("", "parent")


def _portable_basic_index(subcase):
    name = subcase["reference_id"]
    return _index_is_xml_name(name) and all(_worker_name_acceptance(name))


def _basic_form_has_parent_case(form):
    own = (form.get("actions") or {}).get("open_case") or {}
    return form.get("requires") != "none" or _condition(own) != "never"


custom_index_name = _subcase_reader(
    lambda form, subcase: _basic_form_has_parent_case(form)
    and _named_basic_index(subcase) and _portable_basic_index(subcase) and subcase["reference_id"].isascii()
)
custom_index_name.__doc__ = """``forms-and-case-writes/subcases-reference-id-any-other-value``: a basic
subcase's portable saved index name other than ``parent``."""


unicode_basic_index_name = _subcase_reader(
    lambda form, subcase: _basic_form_has_parent_case(form)
    and _named_basic_index(subcase) and _portable_basic_index(subcase)
    and not subcase["reference_id"].isascii()
)


def _invalid_built_basic_index(form, subcase):
    # For a standalone survey, HQ has no parent block to index from.
    return (_named_basic_index(subcase)
            and (form.get("requires", "none") != "none" or _active(_actions(form).get("open_case")))
            and not _index_is_xml_name(subcase["reference_id"]))


invalid_built_basic_index = _subcase_reader(_invalid_built_basic_index)
invalid_ineffective_basic_index = _subcase_reader(
    lambda form, subcase: (_named_basic_index(subcase)
                           and not _index_is_xml_name(subcase["reference_id"])
                           and not _invalid_built_basic_index(form, subcase))
)


def _basic_index_misses_android_floor(_form, subcase):
    """HQ keeps a valid XML name, but the supported Android lexer cannot
    address its generated bind. Formplayer reads the submitted form as ASCII."""
    if not _named_basic_index(subcase):
        return False
    name = subcase["reference_id"]
    return _index_is_xml_name(name) and not _worker_name_acceptance(name)[1]


basic_index_outside_android_floor = _subcase_reader(_basic_index_misses_android_floor)


invalid_basic_index_name = _subcase_reader(
    lambda _form, subcase: (subcase.get("reference_id") is not None
                            and not isinstance(subcase["reference_id"], str))
)


# The retired manifest entry also read dormant rows. Frozen controls
# carrying that entry still exercise the exact old predicate.
stored_extension = _subcase_reader(lambda form, subcase: subcase.get("relationship") == "extension")

extension = _subcase_reader(
    lambda form, subcase: subcase.get("relationship") == "extension" and _condition(subcase) != "never"
)
extension.__doc__ = """``forms-and-case-writes/subcases-relationship-extension``: ``relationship: extension``."""


def not_name_question_repeat(use, manifest):
    """``forms-and-case-writes/subcases-repeat-context-other-than-the-name-question-s-innermost``: a child
    case whose ``repeat_context`` is not its name question's innermost repeat (``get_repeat_context``), read
    in the form's XForm."""
    at, form = _form(use)
    if form is None:
        return None
    xform = at.app.xform(form)
    subcase = at.nearest("OpenSubCaseAction")
    for each in [subcase] if subcase is not None else _subcases(form):
        name = (
            (each.get("name_update") or {}).get("question_path") if isinstance(each.get("name_update"), dict) else None
        )
        if not name:
            continue
        if xform is None:
            return None
        innermost = max(
            (path for path in xform.repeat_paths if name == path or name.startswith(f"{path}/")), key=len, default=""
        )
        if (each.get("repeat_context") or "") != innermost:
            return True
    return False


# An advanced form's actions (``models/form_actions.py::AdvancedFormActions``): its loads
# (``LoadUpdateAction``) and its open actions (``AdvancedOpenCaseAction``), each in its list's order.
ADVANCED_ACTIONS = ("LoadUpdateAction", "AdvancedOpenCaseAction")
# The tag format the advanced Case Management page accepts (``advanced/actions.js::actionBase.validate``), with
# JavaScript's ``\w``, which is ASCII. It is matched whole (``fullmatch``): Python's ``$`` also matches before a
# trailing newline, which JavaScript's does not.
EDITOR_TAG = re.compile(r"[a-zA-Z][\w_-]*(/[a-zA-Z][\w_-]*)*", re.ASCII)


def _advanced_lists(form):
    """A form's loads and open actions, or two empty lists for a form that holds neither. A shadow form's own are
    its ``extra_actions`` (``ShadowForm.extra_actions``), each in the list a use of it sits in."""
    actions = (form.get("extra_actions") or {}) if form.get("doc_type") == "ShadowForm" else _actions(form)
    loads = [action for action in actions.get("load_update_cases") or [] if isinstance(action, dict)]
    opens = [action for action in actions.get("open_cases") or [] if isinstance(action, dict)]
    return loads, opens


def _is_load(action, loads):
    return any(action is load for load in loads)


def _auto_selected(load):
    """Whether a load selects its case itself (``LoadUpdateAction.auto_select``, which HQ wraps as ``None`` where
    it is absent): the advanced editor checks no tag of such a load (``actions.js``, its ``validate``)."""
    return isinstance(load.get("auto_select"), dict)


def _from_fixture(load):
    """Whether a load chooses its case from a lookup table (``load_case_from_fixture``), whose editor accepts a
    blank tag (``actions.js::loadCaseFromFixture.validate``)."""
    return isinstance(load.get("load_case_from_fixture"), dict)


def _indices(action, loads):
    """An action's indices as HQ reads them: a load's one ``case_index`` where its tag is set
    (``LoadUpdateAction.case_indices``), an open action's ``case_indices``."""
    if _is_load(action, loads):
        index = action.get("case_index")
        return [index] if isinstance(index, dict) and index.get("tag") else []
    return [index for index in action.get("case_indices") or [] if isinstance(index, dict)]


def _verdict(verdicts):
    """True where any verdict is, else None where any is, else False."""
    verdicts = list(verdicts)
    return True if True in verdicts else None if None in verdicts else False


def _advanced_reader(test):
    """A reader of an advanced form's actions: ``test(at, form, loads, opens, action, index)`` for the action a
    use sits in (and the index, where it sits in one, else None), or for each of the form's actions where the use
    sits on the form or its action lists as a whole. A use of no advanced form is in no such class."""

    def reader(use, manifest):
        at, form = _form(use)
        if form is None:
            return None
        loads, opens = _advanced_lists(form)
        held = at.nearest(*ADVANCED_ACTIONS)
        index = at.nearest("CaseIndex") if held is not None else None
        actions = [held] if held is not None else [*loads, *opens]
        return _verdict(test(at, form, loads, opens, action, index) for action in actions)

    return reader


def _tag_checked(action, loads):
    """Whether the advanced editor checks an action's tag: every open action, and a load that neither selects its
    case itself nor chooses it from a lookup table (None: that load's editor checks a tag only where one is set)."""
    if not _is_load(action, loads):
        return True
    if _auto_selected(action):
        return False
    return None if _from_fixture(action) else True


def _tag_with_slash(at, form, loads, opens, action, index):
    return "/" in (action.get("case_tag") or "")


tag_with_slash = _advanced_reader(_tag_with_slash)
tag_with_slash.__doc__ = """``forms-and-case-writes/a-load-or-open-action-s-case-tag-containing-which-the-advanced``:
a load's or open action's ``case_tag`` holding ``/``, which the editor's tag format accepts and which HQ builds into
an element name (``xform.py::_make_elem``) and a session datum id ``case_id_<a>/<b>``."""


def _blank_tag(at, form, loads, opens, action, index):
    checked, blank = _tag_checked(action, loads), not action.get("case_tag")
    if checked is None:
        return None if blank else False
    return checked and blank


blank_tag = _advanced_reader(_blank_tag)
blank_tag.__doc__ = """``forms-and-case-writes/case-tag-blank-on-a-non-auto-select-action``: a blank ``case_tag``
on an action whose tag the advanced editor checks, which it marks "Case Tag required"
(``advanced/actions.js::actionBase.validate``); a lookup-table load's editor checks no blank tag, so its blank tag
is left open."""


def _tag_failing_editor_check(at, form, loads, opens, action, index):
    tag = action.get("case_tag")
    if not tag or _tag_checked(action, loads) is not True:
        return False
    if not EDITOR_TAG.fullmatch(tag):
        return True
    return sum(1 for other in [*opens, *loads] if other.get("case_tag") == tag) > 1


tag_failing_editor_check = _advanced_reader(_tag_failing_editor_check)
tag_failing_editor_check.__doc__ = """``forms-and-case-writes/case-tag-of-a-non-auto-select-action-failing-actions-js``:
a non-blank tag on an action whose tag the advanced editor checks, outside its format (letters, digits, ``_`` and
``-``, after a letter, in ``/``-separated parts) or held by another of the form's actions (``getCaseTags('all')``:
its loads and open actions alike), each an error the page marks (``advanced/actions.js::actionBase.validate``). A
blank tag is ``blank-tag``'s."""


def _same_tag(at, form, loads, opens, action, index):
    tag = action.get("case_tag")
    return bool(tag) and sum(1 for other in (*loads, *opens) if other.get("case_tag") == tag) > 1


case_actions_using_the_same_tag = _advanced_reader(_same_tag)
case_actions_using_the_same_tag.__doc__ = """``forms-and-case-writes/case-actions-using-the-same-tag``: a nonblank
``case_tag`` another of the form's loads or open actions also holds, whatever the editor checks of either; HQ's
build resolves an index or a connection by tag (``actions_meta_by_tag``), so the second action is lost."""


# The automatic modes the advanced editor offers (``advanced/case_config_ui.js::getAutoSelectModes``): ``case``
# only after the first load, which ``auto-select-mode-case-naming-itself-a-later-load-or-an-open`` reads.
EDITOR_AUTO_SELECT_MODES = frozenset({"raw", "user", "fixture", "usercase", "case"})


def _auto_select(action, loads):
    """A load's ``auto_select`` object, or None for an open action or a load that chooses its case."""
    if not _is_load(action, loads) or not _auto_selected(action):
        return None
    return action["auto_select"]


def _worker_mode_with_another_type(at, form, loads, opens, action, index):
    auto = _auto_select(action, loads)
    return auto is not None and auto.get("mode") == "usercase" and action.get("case_type") != "commcare-user"


worker_mode_with_another_type = _advanced_reader(_worker_mode_with_another_type)
worker_mode_with_another_type.__doc__ = """``forms-and-case-writes/worker-record-selection-with-another-case-type``:
a load selected in the ``usercase`` mode whose ``case_type`` is not ``commcare-user``, which the editor sets as it
chooses that mode (``advanced/actions.js``)."""


def _unknown_auto_mode(at, form, loads, opens, action, index):
    auto = _auto_select(action, loads)
    mode = auto.get("mode") if auto is not None else None
    return bool(mode) and mode not in EDITOR_AUTO_SELECT_MODES


unknown_auto_mode = _advanced_reader(_unknown_auto_mode)
unknown_auto_mode.__doc__ = """``forms-and-case-writes/automatic-choice-with-an-unknown-mode``: a load's nonblank
``auto_select.mode`` the editor does not offer (``EDITOR_AUTO_SELECT_MODES``), ``location`` among them. A blank mode
is ``an-auto-select-load-with-a-blank-mode-or-a-blank-case-type``'s."""


def _table_choice_without_its_source(at, form, loads, opens, action, index):
    auto = _auto_select(action, loads)
    if auto is None or auto.get("mode") != "fixture":
        return False
    if not auto.get("value_source") or not auto.get("value_key"):
        return True
    # A named table and field: whether the project space holds them is the lookup catalog's.
    return None


table_choice_without_its_source = _advanced_reader(_table_choice_without_its_source)
table_choice_without_its_source.__doc__ = """
``forms-and-case-writes/automatic-table-choice-without-its-table-or-column``: a ``fixture`` load with no table tag
(``value_source``) or no field (``value_key``). A table the project space holds is read where the reading resolves
the tag against its lookup catalog; the app's JSON alone names it and says nothing of whether it is there, so a
named table and field are left undecided here (None)."""



def inactive_inline_search_is_retained(use, manifest):
    """A saved inline flag is dormant on an Android-only list-first menu."""
    at = _json(use)
    if at is None or at.key != "inline_search":
        return None
    settings = at.nearest("CaseSearch")
    return (
        isinstance(settings, dict)
        and at.value is True
        and settings.get("auto_launch") is not True
        and at.app.doc.get("cloudcare_enabled") is False
    )


def inline_preference_without_search_rows(use, manifest):
    """HQ exposes the saved flag but builds no Search without properties or default properties."""
    at = _json(use)
    if at is None:
        return None
    settings = at.nearest("CaseSearch")
    return (isinstance(settings, dict)
            and settings.get("inline_search") is True
            and not (settings.get("properties") or settings.get("default_properties")))


def root_advanced_inline_search_without_query(use, manifest):
    """The root Advanced entry uses manual load datums but does not emit its inline Query."""
    at = _json(use)
    module = at.nearest("AdvancedModule") if at is not None else None
    if not isinstance(module, dict) or module.get("root_module_id"):
        return False
    parent = module.get("parent_select")
    if isinstance(parent, dict) and parent.get("active") is True:
        return False
    settings = module.get("search_config")
    if (not isinstance(settings, dict) or settings.get("inline_search") is not True
            or settings.get("auto_launch") is not True):
        return False
    if not (settings.get("properties") or settings.get("default_properties")):
        return False
    return any(
        isinstance(load, dict) and not (load.get("auto_select") or load.get("load_case_from_fixture"))
        for form in module.get("forms", ()) if isinstance(form, dict)
        for load in _actions(form).get("load_update_cases", ())
    )


def _opening_ids(form, loads, opens):
    """The session ids an advanced form's entry writes before parent alignment, in HQ's order
    (``EntriesHelper.configure_entry_advanced_form``): each load's ``case_id_<tag>``, each computed datum's id, and
    each root open action's ``case_id_new_<type>_<i>``."""
    ids = [f"case_id_{load.get('case_tag')}" for load in loads if load.get("case_tag")]
    ids += [datum.get("datum_id") for datum in form.get("arbitrary_datums") or [] if isinstance(datum, dict)]
    ids += [
        f"case_id_new_{action.get('case_type')}_{i}"
        for i, action in enumerate(opens)
        if not action.get("repeat_context")
    ]
    return [value for value in ids if value]


def _aligned(at):
    """Whether the form's menu sits under another menu, whose first form's datums HQ aligns the form's own to
    (``EntriesHelper.add_parent_datums``)."""
    module = at.nearest("AdvancedModule", "Module")
    return isinstance(module, dict) and bool(module.get("root_module_id"))


def _aligned_entry_ids(app, module, form, loads, opens):
    """The session ids of an advanced form's entry once HQ aligns it to its root's first form, in HQ's order, or
    None where the root's datums are not followed here (``_root_selection_datums``) or a load chooses from a lookup
    table. HQ's datums are each load's (``case_id_<tag>``; one selected in a mode of its own loads no case type and
    asks for no selection) and each computed datum's (``get_datum_meta_assertions_advanced``), aligned to the
    root's (``add_parent_datums``): a datum whose id a root datum holds, as first read, is renamed
    ``<id>_<case type>``; a root datum that asks for no selection joins the entry under its own id; and each that
    asks for one takes the child's next datum where both load one case type, which takes the root's id. Each root
    open action's new case id follows, unaligned (``get_new_case_id_datums_meta``)."""
    root = app.root(module)
    parents = _root_selection_datums(app, root) if root is not None else []
    if parents is None:
        return None
    datums = []
    for load in loads:
        if _from_fixture(load):
            return None
        auto = _auto_selected(load) and (load["auto_select"].get("mode") or None)
        tag = load.get("case_tag")
        datums.append({"id": f"case_id_{tag}", "type": None if auto else load.get("case_type"), "action": True})
    for datum in form.get("arbitrary_datums") or []:
        if isinstance(datum, dict) and datum.get("datum_id"):
            datums.append({"id": datum.get("datum_id"), "type": None, "action": False})
    return [datum["id"] for datum in _align_entry_datums(datums, parents)] + [
        f"case_id_new_{action.get('case_type')}_{position}"
        for position, action in enumerate(opens) if not action.get("repeat_context")
    ]


def _align_entry_datums(datums, parents):
    """Join one entry to its parent without changing the parent's datums."""
    by_id = {datum["id"]: datum for datum in datums}
    joined = []
    remaining = list(datums)
    for parent_id, parent_type, selects in parents:
        if parent_id in by_id:
            renamed = by_id[parent_id]
            renamed["id"] = f"{renamed['id']}_{renamed['type']}"
        if not selects:
            joined.append({"id": parent_id, "type": parent_type, "selects": False})
            continue
        if remaining and remaining[0]["action"] and remaining[0]["type"] == parent_type:
            remaining[0]["id"] = parent_id
            joined.append(remaining.pop(0))
    return joined + remaining


def opening_values_sharing_a_session_name(use, manifest):
    """``forms-and-case-writes/opening-values-sharing-a-physical-session-name``: an advanced form two of whose
    opening values (a load, a computed datum, a root open action's new case) take one session id. Read from the ids
    before alignment, and in a menu under another from the ids once HQ aligns them (``_aligned_entry_ids``), where
    alignment may rename a load onto another's id; None where that alignment is not followed here."""
    at, form = _form(use)
    if form is None or form.get("doc_type") != "AdvancedForm":
        return False if form is not None else None
    loads, opens = _advanced_lists(form)
    ids = _opening_ids(form, loads, opens)
    if len(set(ids)) < len(ids):
        return True
    if not _aligned(at):
        return False
    module = at.app.module_of(form)
    aligned = _aligned_entry_ids(at.app, module, form, loads, opens) if module is not None else None
    if aligned is None:
        return None
    return len(set(aligned)) < len(aligned)


def automatic_connection_renamed_by_parent(use, manifest):
    """``forms-and-case-writes/automatic-connection-to-a-load-renamed-by-its-parent``: a load selected in the
    ``case`` mode from an earlier load, in a form whose menu sits under another, where alignment may give that
    earlier load the root's id while the connection still names ``case_id_<tag>``. A form in a menu of its own
    holds none; under another menu, whether the earlier load keeps its id is the alignment's: None there."""
    at, form = _form(use)
    if form is None:
        return None
    loads, _ = _advanced_lists(form)
    connected = any(
        isinstance(load.get("auto_select"), dict) and load["auto_select"].get("mode") == "case" for load in loads
    )
    if not connected:
        return False
    return None if _aligned(at) else False


def _slash_property_on_indexed_load(at, form, loads, opens, action, index):
    if not _is_load(action, loads) or not _indices(action, loads):
        return False
    written = [key for key in (action.get("case_properties") or {})]
    preloaded = [value for value in (action.get("preload") or {}).values() if isinstance(value, str)]
    return any("/" in name for name in (*written, *preloaded))


slash_property_on_indexed_load = _advanced_reader(_slash_property_on_indexed_load)
slash_property_on_indexed_load.__doc__ = """
``forms-and-case-writes/loadupdateaction-preload-or-case-properties-property-with-on-a``:
a load with a ``case_index`` whose ``case_properties`` key or ``preload`` property (a preload maps a question
path to a property) holds ``/``, which HQ's validator checks as a child case's name
(``AdvancedFormValidator.check_actions``) and the editor refuses ("Parent property references not allowed for
subcases", ``advanced/case_properties.js``)."""


def _index_on_auto_select_or_first_load(at, form, loads, opens, action, index):
    if not _is_load(action, loads) or not _indices(action, loads):
        return False
    return _auto_selected(action) or action is loads[0]


index_on_auto_select_or_first_load = _advanced_reader(_index_on_auto_select_or_first_load)
index_on_auto_select_or_first_load.__doc__ = """
``forms-and-case-writes/loadupdateaction-case-index-on-an-auto-selected-load-or-on-the``:
a load's ``case_index`` on a load that selects its case itself or on the form's first load, where the editor
offers no "This case is a subcase of the previous case" (``case_config_advanced.html``)."""


def _tag_names_other_than_previous_load(at, form, loads, opens, action, index):
    if not _is_load(action, loads) or not _indices(action, loads):
        return False
    tag = action["case_index"].get("tag")
    if not any(other.get("case_tag") == tag for other in (*loads, *opens)):
        # A tag naming no action is HQ's build's own refusal (``missing parent tag``), another entry's.
        return False
    position = next(i for i, load in enumerate(loads) if load is action)
    previous = loads[position - 1].get("case_tag") if position > 0 else None
    return tag != previous


tag_names_other_than_previous_load = _advanced_reader(_tag_names_other_than_previous_load)
tag_names_other_than_previous_load.__doc__ = """
``forms-and-case-writes/loadupdateaction-case-index-tag-naming-a-load-other-than-the-one``:
a load's ``case_index.tag`` naming an action other than the load just before it in ``load_update_cases``, the
only action the editor links a load to (``advanced/actions.js``, the load's ``subcase`` write). A tag naming no
action is ``forms-and-case-writes/case-index-tag-naming-no-action``'s, which HQ's build refuses."""


_UNREAD = object()


def _ascii_names(text):
    """``text`` with each name Formplayer's lexer reads that holds a letter outside ASCII written as the ASCII name
    ``n``, so this port of Core's lexer (which reads only ASCII) reads its tokens: a name starts at a character the
    worker table holds as a name's first and runs over the characters it holds in a name. None where a character
    outside every name is not ASCII, which Core's lexer refuses (its operators and punctuation are all ASCII), and
    ``_UNREAD`` for a text with a quote mark, whose strings this does not read."""
    if "'" in text or '"' in text:
        return _UNREAD
    web = _worker_name_ranges()[0]

    def holds(character, ranges):
        code = ord(character)
        return any(low <= code <= high for low, high in zip(ranges[::2], ranges[1::2]))

    spelled, i = [], 0
    while i < len(text):
        if holds(text[i], web["initial"]):
            end = i + 1
            while end < len(text) and (holds(text[end], web["initial"]) or holds(text[end], web["continuationOnly"])):
                end += 1
            run = text[i:end]
            spelled.append(run if run.isascii() else "n")
            i = end
        elif text[i].isascii():
            spelled.append(text[i])
            i += 1
        else:
            return None
    return "".join(spelled)


def _load_index_filter(name):
    """What the workers do with the list filter HQ's build writes for a chosen load's index name,
    ``instance('casedb')/casedb/case[…][index/<name>=…]`` (``entries.py::EntriesHelper.get_parent_filter_by_ref_id``
    writes the name as stored): ``fails`` where no worker runs it, ``runs`` for every other filter, None where this
    port does not read the name. Each failing class is one both workers were walked over
    (``proof/formplayer/test_advanced_index_unicode.py``): a filter that does not parse, a blank name included (Core
    parses it while it reads the suite, ``EntityDatum``, ``XPathReference.getPathExpr``, so neither worker installs
    the app); ``index/*`` (Core's case index lookup takes the step by its name, which a wildcard has none of,
    ``CaseInstanceTreeElement.translateFilterExpr``); a path past an index or to an attribute of the index element
    (no case holds the node, and the list stops there, ``XPathPathExpr.eval``). Both workers list cases for one
    index name with Core's whitespace around it, a predicate on it and an ``or`` beside it, and no walk shows a
    worker stopping on any other filter that parses. Android at the supported floor reads no name Formplayer's lexer
    does not."""
    if _worker_name_acceptance(name.strip(" \n\t\f\r"))[0]:
        return "runs"
    spelled = _ascii_names(name)
    if spelled is None:
        return "fails"
    if spelled is _UNREAD:
        return None
    built = core_xpath_tree(
        f"instance('casedb')/casedb/case[index/{spelled}=instance('commcaresession')/session/data/case_id]"
    )
    if built is None:
        return "fails"
    match built:
        case ("path", "SLASH", ("call", "instance", (("str", "casedb"),)), (_, ("step", "child", "case", (where,)))):
            pass
        case _:
            return "runs"
    match where:
        case ("EQ", ("path", None, None, (("step", "child", "index", ()), *rest)), _) if rest:
            pass
        case _:
            return "runs"

    def named(step, axes=("child",)):
        return step[1] in axes and not step[3] and "*" not in step[2] and not step[2].endswith("()")

    if len(rest) > 1:
        return "fails" if all(named(step) for step in rest) else "runs"
    step, = rest
    if step == ("step", "child", "*", ()) or named(step, ("attribute",)):
        return "fails"
    return "runs"


def _load_index_name_reading(action, loads):
    """How the workers run the list filter HQ's build writes for a chosen load's index name (``_load_index_filter``):
    ``held`` for a name both lexers read as one XML name, ``runs`` or ``fails`` as the filter does, and None for a load
    that is no chosen load indexed to the load before it, a stored ``reference_id`` that is no text, and a name this
    port does not read."""
    if not _is_load(action, loads) or not _indices(action, loads) or _auto_selected(action):
        return None
    position = next(i for i, load in enumerate(loads) if load is action)
    if position == 0 or action["case_index"].get("tag") != loads[position - 1].get("case_tag"):
        return None
    name = action["case_index"].get("reference_id", "parent")
    if not isinstance(name, str):
        return None
    web, android = _worker_name_acceptance(name)
    if web and android and _index_is_xml_name(name):
        return "held"
    return _load_index_filter(name)


def _load_index_name_class(reading):
    def test(at, form, loads, opens, action, index):
        return _load_index_name_reading(action, loads) == reading

    return test


load_index_name_fails = _advanced_reader(_load_index_name_class("fails"))
load_index_name_fails.__doc__ = """
``forms-and-case-writes/load-index-name-no-worker-runs-in-the-list-filter``: a chosen load's
``case_index.reference_id`` whose list filter ``[index/<name>=…]`` no worker runs (``_load_index_filter``): a filter
that does not parse, a blank name included, ``*``, a path past an index, or an attribute of the index element."""

load_index_name_runs = _advanced_reader(_load_index_name_class("runs"))
load_index_name_runs.__doc__ = """
``forms-and-case-writes/load-index-name-a-worker-runs-that-nova-does-not-hold``: a chosen load's
``case_index.reference_id`` Nova does not hold whose list filter is not one no worker runs (``_load_index_filter``):
one name Formplayer's lexer reads that Nova does not hold (a letter only its table holds, or no XML name), with or
without whitespace around it, or a filter that parses as more than one name, such as a predicate or an operator."""


def _open_action_slash_key(at, form, loads, opens, action, index):
    if _is_load(action, loads):
        return False
    return any("/" in key for key in action.get("case_properties") or {})


open_action_slash_key = _advanced_reader(_open_action_slash_key)
open_action_slash_key.__doc__ = """``forms-and-case-writes/advancedopencaseaction-case-properties-key-with-parent-p``:
an open action's ``case_properties`` key holding ``/``."""


def _shared_block_in_repeat(at, form, loads, opens, action, index):
    if _is_load(action, loads) or not action.get("repeat_context"):
        return False
    sharing = [other for other in opens if other.get("repeat_context") == action["repeat_context"]]
    indexed = [other for other in sharing if _indices(other, loads)]
    return len(sharing) > 1 and len(indexed) < 2


shared_block_in_repeat = _advanced_reader(_shared_block_in_repeat)
shared_block_in_repeat.__doc__ = """
``forms-and-case-writes/two-or-more-open-actions-whose-repeat-context-is-one-repeat``:
an open action in a repeat that another open action shares, where fewer than two of the repeat's open actions
carry ``case_indices``: HQ nests each block under ``case_<tag>`` only where the repeat holds two indexed open
actions (``xform.py::_create_casexml_advanced``, ``get_action_path``;
``AdvancedFormActions.count_subcases_per_repeat_context``), so otherwise their blocks share one path."""


def _innermost_repeat(xform, path):
    return max(
        (repeat for repeat in xform.repeat_paths if path == repeat or path.startswith(f"{repeat}/")),
        key=len,
        default="",
    )


def _open_action_not_name_question_repeat(at, form, loads, opens, action, index):
    if _is_load(action, loads):
        return False
    name = action.get("name_update")
    path = name.get("question_path") if isinstance(name, dict) else None
    if not path:
        return False
    xform = at.app.xform(form)
    if xform is None:
        return None
    return (action.get("repeat_context") or "") != _innermost_repeat(xform, path)


open_action_not_name_question_repeat = _advanced_reader(_open_action_not_name_question_repeat)
open_action_not_name_question_repeat.__doc__ = """
``forms-and-case-writes/advancedopencaseaction-repeat-context-other-than-the-name``:
an open action whose ``repeat_context`` is not its name question's innermost repeat, which the advanced save writes
from the name question (``advanced/actions.js``, ``openCaseAction.unwrap``; ``advanced/case_config_ui.js``,
``get_repeat_context``), read in the form's XForm."""


def _index_tags(action, loads, index):
    """The tags of the action's indices a use reads: the one it sits in, else every one."""
    return [index.get("tag")] if index is not None else [each.get("tag") for each in _indices(action, loads)]


def _tag_names_own_or_later_open_action(at, form, loads, opens, action, index):
    if _is_load(action, loads):
        return False
    position = next(i for i, other in enumerate(opens) if other is action)
    later = {other.get("case_tag") for other in opens[position:] if other.get("case_tag")}
    return any(tag in later for tag in _index_tags(action, loads, index))


tag_names_own_or_later_open_action = _advanced_reader(_tag_names_own_or_later_open_action)
tag_names_own_or_later_open_action.__doc__ = """
``forms-and-case-writes/advancedopencaseaction-case-indices-naming-its-own-or-a-later``:
an open action's index whose tag is its own or a later open action's, which the parent select never lists
(``advanced/case_config_ui.js::getCaseTags('subcase')``: the loads, and the open actions before it)."""


def _relationship_question_in_repeat(at, form, loads, opens, action, index):
    indices = [index] if index is not None else _indices(action, loads)
    paths = [each.get("relationship_question") for each in indices if each.get("relationship_question")]
    if not paths:
        return False
    xform = at.app.xform(form)
    if xform is None:
        return None
    return any(xform.in_repeat(path) for path in paths)


relationship_question_in_repeat = _advanced_reader(_relationship_question_in_repeat)
relationship_question_in_repeat.__doc__ = """``forms-and-case-writes/caseindex-relationship-question-inside-a-repeat``:
an index's ``relationship_question`` inside a repeat, which the editor's question picker leaves out
(``case_config_advanced.html``, ``getQuestions('all', false, false)``), read in the form's XForm."""


def _open_relationship_from_unrestricted_text(at, form, loads, opens, action, index):
    if _is_load(action, loads):
        return False
    xform = at.app.xform(form)
    if xform is None:
        return None
    chosen = {load.get("case_tag") for load in loads if not _auto_selected(load)}
    opened = {other.get("case_tag") for other in opens}
    earlier_open = False
    indices = _indices(action, loads)
    for candidate in indices:
        tag = candidate.get("tag")
        if ((index is None or candidate is index) and not earlier_open and tag in chosen
                and loads and not _auto_selected(loads[0]) and tag == loads[0].get("case_tag")
                and len(indices) == 1 and candidate.get("reference_id", "parent") in ("", "parent")
                and (action.get("open_condition") or {}).get("type") == "always"):
            path = candidate.get("relationship_question") or ""
            if (candidate.get("relationship") == "question" and path.startswith("/data/") and path.count("/") == 2
                    and path == (action.get("name_update") or {}).get("question_path")):
                bind = xform.bind(path)
                controls = xform.question_controls(path)
                if (bind is not None and _vellum_type(bind.get("type") or "string") == "string"
                        and not (bind.get("constraint") or "").strip()
                        and len(controls) == 1 and _local(controls[0]) == "input"):
                    return True
        earlier_open = earlier_open or tag in opened
    return False


open_relationship_from_unrestricted_text = _advanced_reader(_open_relationship_from_unrestricted_text)


def _open_relationship_from_text_or_choice_answer(at, form, loads, opens, action, index):
    if _is_load(action, loads):
        return False
    xform = at.app.xform(form)
    if xform is None:
        return None
    choices = {load.get("case_tag") for load in loads if not _auto_selected(load)}
    chosen = {load.get("case_tag") for load in loads if not _auto_selected(load) and not _from_fixture(load)}
    opened = {other.get("case_tag") for other in opens}
    plain_open = not (action.get("repeat_context") or at.app.doc.get("case_sharing")
                      or "owner_id" in (action.get("case_properties") or {}))
    earlier_open = False
    for link in _indices(action, loads):
        after_open, earlier_open = earlier_open, earlier_open or link.get("tag") in opened
        if index is not None and link is not index:
            continue
        path = link.get("relationship_question")
        if link.get("tag") not in choices or link.get("relationship") != "question" or not path or xform.in_repeat(path):
            continue
        controls = xform.question_controls(path)
        if len(controls) != 1 or _local(controls[0]) not in ("input", "select1"):
            continue
        bind = xform.bind(path)
        text_answer = bind is not None and _vellum_type(bind.get("type") or "string") == "string"
        any_answer = plain_open and not after_open and link.get("tag") in chosen
        if ((text_answer or any_answer)
                and not _open_relationship_from_unrestricted_text(at, form, loads, opens, action, link)
                and not _open_relationship_from_constrained_text(at, form, loads, opens, action, link)):
            return True
    return False


open_relationship_from_text_or_choice_answer = _advanced_reader(_open_relationship_from_text_or_choice_answer)
open_relationship_from_text_or_choice_answer.__doc__ = """
``forms-and-case-writes/advanced-open-relationship-from-text-or-choice-answer``: an open action's index to a
selected case whose ``relationship`` is ``question`` and whose ``relationship_question`` is one ``input`` or
``select1`` outside any repeat, under any link name and on any open condition. HQ's build binds the index's
``@relationship`` to the answer and the create's ``owner_id`` to whether it is ``extension``
(``xform.py::XForm._create_casexml_advanced``), whatever the question. A Text or Single choice answer (a string bind)
is in the class wherever it sits. An answer of any other type, or with no bind, is in it only on a plain create: an
open action with no ``repeat_context`` and no ``owner_id`` update, in an app without case sharing, whose link names a
case the worker chooses (not from a lookup table) before any index naming an open action. Those other answers beside
an owner update, case sharing, a repeated create or an earlier open index are the reader's
``...-the-index-naming-a`` claim or a refusal, never this class. The root case-name Text the
``...-from-unrestricted-text`` and ``...-from-constrained-text`` classes take is theirs."""


def _open_relationship_from_constrained_text(at, form, loads, opens, action, index):
    if _is_load(action, loads) or not loads or _auto_selected(loads[0]) or _from_fixture(loads[0]):
        return False
    indices = _indices(action, loads)
    if len(indices) != 1 or (index is not None and index is not indices[0]):
        return False
    link = indices[0]
    path = link.get("relationship_question") or ""
    name = action.get("name_update") or {}
    if (
        link.get("relationship") != "question"
        or link.get("reference_id") != "parent"
        or link.get("tag") != loads[0].get("case_tag")
        or name.get("question_path") != path
        or not path.startswith("/data/")
        or path.count("/") != 2
        or action.get("repeat_context")
        or (action.get("open_condition") or {}).get("type") != "always"
        or (action.get("close_condition") or {}).get("type") != "never"
        or "owner_id" in (action.get("case_properties") or {})
        or at.app.doc.get("case_sharing")
    ):
        return False
    xform = at.app.xform(form)
    if xform is None:
        return None
    bind = xform.bind(path)
    node = xform.node(path)
    controls = xform.question_controls(path)
    return (
        bind is not None
        and node is not None and not (node.text or "").strip()
        and not bind.get("relevant")
        and (bind.get("required") is None or expression_tree(bind.get("required")) == expression_tree("true()"))
        and expression_tree(bind.get("constraint") or "") == expression_tree(". = 'child' or . = 'extension'")
        and _vellum_type(bind.get("type") or "string") == "string"
        and len(controls) == 1 and _local(controls[0]) == "input"
    )


open_relationship_from_constrained_text = _advanced_reader(_open_relationship_from_constrained_text)


def _question_relationship_to_open_action(at, form, loads, opens, action, index):
    if _is_load(action, loads):
        return False
    opened = {other.get("case_tag") for other in opens if other.get("case_tag")}
    indices = [index] if index is not None else _indices(action, loads)
    return any(each.get("relationship") == "question" and each.get("tag") in opened for each in indices)


question_relationship_to_open_action = _advanced_reader(_question_relationship_to_open_action)
question_relationship_to_open_action.__doc__ = """
``forms-and-case-writes/caseindex-relationship-question-relationship-question-the-index-naming-an``:
an open action's index whose ``relationship`` is ``question`` and whose tag names an open action: HQ writes its
relationship and owner binds on the parent's block (``xform.py::_create_casexml_advanced``)."""


def _question_relationship_after_open_action_index(at, form, loads, opens, action, index):
    if _is_load(action, loads):
        return False
    opened = {other.get("case_tag") for other in opens if other.get("case_tag")}
    loaded = {load.get("case_tag") for load in loads if load.get("case_tag")}
    indices = _indices(action, loads)
    for position, each in enumerate(indices):
        if index is not None and each is not index:
            continue
        if each.get("relationship") != "question" or each.get("tag") not in loaded:
            continue
        if any(earlier.get("tag") in opened for earlier in indices[:position]):
            return True
    return False


question_relationship_after_open_action_index = _advanced_reader(_question_relationship_after_open_action_index)
question_relationship_after_open_action_index.__doc__ = """
``forms-and-case-writes/caseindex-relationship-question-on-an-index-to-a-load-that``:
an open action's index to a load whose ``relationship`` is ``question``, after an index of the same open action to
an open action: resolving that parent first replaces the child's path, so HQ writes this index's relationship and
owner binds on the parent's block (``xform.py::_create_casexml_advanced``)."""


def _outside_parent_repeat(at, form, loads, opens, action, index):
    if _is_load(action, loads):
        return False
    contexts = {other.get("case_tag"): other.get("repeat_context") or "" for other in opens if other.get("case_tag")}
    child = action.get("repeat_context") or ""
    for tag in _index_tags(action, loads, index):
        parent = contexts.get(tag)
        if parent and child != parent and not child.startswith(f"{parent}/"):
            return True
    return False


outside_parent_repeat = _advanced_reader(_outside_parent_repeat)
outside_parent_repeat.__doc__ = """
``forms-and-case-writes/an-advanced-open-action-indexed-to-an-open-action-that-has-a-neither``:
an open action indexed to an open action in a repeat, whose own ``repeat_context`` is neither that repeat nor a
path inside it (HQ's own check, ``AdvancedFormValidator.check_actions``, compares text prefixes, so ``/data/rep2``
passes it beside ``/data/rep``; the class reads paths by their steps)."""


def _root_selection_datums(app, root, visited=frozenset()):
    """The datums of the first form of a child menu's root, as HQ aligns the child's datums to them
    (``suite_xml/sections/entries.py::EntriesHelper._get_first_forms_datums``): each ``(id, case type, whether
    it asks for a selection)``, or None where the root holds a shape this does not follow (a mirror menu, a
    parent selection or a several-case list before the form, a lookup-table load, CommCare Supply's product)."""
    if id(root) in visited:
        return None
    parent = app.root(root)
    inherited = _root_selection_datums(app, parent, visited | {id(root)}) if parent is not None else []
    if inherited is None:
        return None

    def align(own):
        return [(datum["id"], datum["type"], datum["selects"]) for datum in _align_entry_datums(own, inherited)]

    forms = _forms(root)
    if not forms:
        return []
    if root.get("doc_type") not in ("Module", "AdvancedModule"):
        return None
    form = forms[0]
    if form.get("doc_type") == "AdvancedForm":
        loads, opens = _advanced_lists(form)
        datums = []
        for load in loads:
            if _from_fixture(load) or load.get("show_product_stock"):
                return None
            auto = _auto_selected(load) and (load["auto_select"].get("mode") or None)
            datums.append({"id": f"case_id_{load.get('case_tag')}", "type": None if auto else load.get("case_type"),
                           "selects": not auto, "action": True})
        datums.extend({"id": datum["datum_id"], "type": None, "selects": False, "action": False}
                      for datum in form.get("arbitrary_datums") or []
                      if isinstance(datum, dict) and datum.get("datum_id"))
        datums = align(datums)
        for position, action in enumerate(opens):
            if not action.get("repeat_context"):
                datums.append((f"case_id_new_{action.get('case_type')}_{position}", action.get("case_type"), False))
        return datums
    if form.get("doc_type") != "Form":
        return None
    datums = []
    if _requires(form) == "case":
        if (root.get("parent_select") or {}).get("active"):
            return None
        if ((root.get("case_details") or {}).get("short") or {}).get("multi_select"):
            return None
        datums.append(("case_id", root.get("case_type"), True))
    actions = _actions(form)
    opens_case = _active(actions.get("open_case"))
    if opens_case:
        datums.append((f"case_id_new_{root.get('case_type')}_0", root.get("case_type"), False))
    for position, subcase in enumerate(_subcases(form)):
        if _active(subcase) and not subcase.get("repeat_context"):
            number = position + 1 if opens_case else position
            datums.append((f"case_id_new_{subcase.get('case_type')}_{number}", subcase.get("case_type"), False))
    if inherited:
        return align([{"id": datum, "type": case_type, "selects": selects, "action": True}
                      for datum, case_type, selects in datums])
    return datums

def _aligned_load_datums(app, module, loads):
    """Each load's datum id in a form of ``module`` once HQ aligns it to its root's first form
    (``entries.py::EntriesHelper.add_parent_datums``), by the load's identity, or None where the root's datums
    are not followed here (``_root_selection_datums``). A datum whose id a root datum holds is renamed
    ``<id>_<case type>``; then each root datum that asks for a selection takes the child's next datum where both
    load one case type, and that datum takes the root's id."""
    root = app.root(module)
    if root is None:
        return {id(load): f"case_id_{load.get('case_tag')}" for load in loads}
    parents = _root_selection_datums(app, root)
    if parents is None:
        return None
    datums = []
    for load in loads:
        if _from_fixture(load) or load.get("show_product_stock"):
            return None
        auto = _auto_selected(load) and (load["auto_select"].get("mode") or None)
        datums.append({"id": f"case_id_{load.get('case_tag')}", "type": None if auto else load.get("case_type")})
    by_id = {datum["id"]: datum for datum in datums}
    remaining = list(datums)
    for parent_id, parent_type, selects in parents:
        if parent_id in by_id:
            renamed = by_id[parent_id]
            renamed["id"] = f"{renamed['id']}_{renamed['type']}"
        if not selects:
            continue
        if remaining and remaining[0]["type"] is not None and remaining[0]["type"] == parent_type:
            remaining.pop(0)["id"] = parent_id
    return {id(load): datum["id"] for load, datum in zip(loads, datums, strict=True)}


def _load_with_renamed_datum(at, form, loads, opens, action, index):
    if _is_load(action, loads):
        return False
    by_tag = {load.get("case_tag"): load for load in loads if load.get("case_tag")}
    named = [by_tag[tag] for tag in _index_tags(action, loads, index) if tag in by_tag]
    if not named:
        return False
    module = at.app.module_of(form)
    if module is None:
        return None
    if at.app.root(module) is None:
        return False
    aligned = _aligned_entry_ids(at.app, module, form, loads, opens)
    if aligned is None:
        return None
    supplied = set(aligned)
    return any(f"case_id_{load.get('case_tag')}" not in supplied for load in named)


load_with_renamed_datum = _advanced_reader(_load_with_renamed_datum)
load_with_renamed_datum.__doc__ = """
``forms-and-case-writes/an-advanced-open-action-s-index-to-a-load-whose-datum-hq-renames``:
an open action's index to a load whose datum HQ renames in a child menu (``entries.py::add_parent_datums``),
while the index reads ``case_id_<tag>`` (``xform.py::_create_casexml_advanced``). This class requires the
original name to be absent from the entire entry. A root's inherited automatic datum can still supply it."""


def _auto_select_blank_mode_or_case_type(at, form, loads, opens, action, index):
    if not _is_load(action, loads) or not _auto_selected(action):
        return False
    return not action["auto_select"].get("mode") or not action.get("case_type")


auto_select_blank_mode_or_case_type = _advanced_reader(_auto_select_blank_mode_or_case_type)
auto_select_blank_mode_or_case_type.__doc__ = """
``forms-and-case-writes/an-auto-select-load-with-a-blank-mode-or-a-blank-case-type``:
a load that selects its case itself whose ``auto_select.mode`` or ``case_type`` is blank, which the advanced editor
marks "Autoselect mode required" or "Expected case type required" (``advanced/actions.js``,
``loadUpdateAction.validate``). A load that does not select its case itself is in no such class."""


def _auto_select_case_not_an_earlier_load(at, form, loads, opens, action, index):
    if not _is_load(action, loads) or not _auto_selected(action):
        return False
    if action["auto_select"].get("mode") != "case":
        return False
    position = next(i for i, load in enumerate(loads) if load is action)
    earlier = {load.get("case_tag") for load in loads[:position] if load.get("case_tag")}
    return action["auto_select"].get("value_source") not in earlier


auto_select_case_not_an_earlier_load = _advanced_reader(_auto_select_case_not_an_earlier_load)
auto_select_case_not_an_earlier_load.__doc__ = """
``forms-and-case-writes/auto-select-mode-case-naming-itself-a-later-load-or-an-open``:
an ``auto_select`` in ``case`` mode whose ``value_source`` is not the tag of a load before it, since the source
select lists only the earlier loads (``advanced/case_config_ui.js::getCaseTags('auto-select')``). Every other
mode, the worker's ``usercase`` among them, is in no such class."""


def _shows_product_stock(load):
    """Whether a load turns CommCare Supply's product stock on: ``show_product_stock`` true, or a
    ``product_program`` (``LoadUpdateAction``)."""
    return bool(load.get("show_product_stock")) or bool(load.get("product_program"))


def _commtrack_on(at, form, loads, opens, action, index):
    return _is_load(action, loads) and _shows_product_stock(action)


commtrack_on = _advanced_reader(_commtrack_on)
commtrack_on.__doc__ = """``forms-and-case-writes/show-product-stock-true-or-a-non-empty-product-program``: a load
whose ``show_product_stock`` is true or whose ``product_program`` is not blank (``LoadUpdateAction``), CommCare
Supply's content. HQ's advanced editor writes ``false`` and ``""`` (``advanced/case_config_ui.js``, its new load's
``show_product_stock`` and ``product_program``), which are no use of the class."""


def _shadow_extra_loads(form):
    """A mirror form's own loads (``ShadowForm.extra_actions.load_update_cases``)."""
    extra = form.get("extra_actions") or {}
    return [load for load in extra.get("load_update_cases") or [] if isinstance(load, dict)]


def _shadow_loads_read(use):
    """The mirror form a use sits in and the loads of its ``extra_actions`` the use reads (the one it sits in, else
    every one): ``(form, loads)``, the form None where the use sits in no mirror form (``ShadowForm``)."""
    at, form = _form(use)
    if form is None or form.get("doc_type") != "ShadowForm":
        return None, ()
    extra = _shadow_extra_loads(form)
    held = at.nearest("LoadUpdateAction")
    if held is not None and any(held is load for load in extra):
        return form, (held,)
    return form, tuple(extra)


def shadow_commtrack_on(use, manifest):
    """``forms-and-case-writes/extra-actions-load-update-cases-show-product-stock-true-or-a-non``: a mirror form's
    own load (``extra_actions``) whose ``show_product_stock`` is true or whose ``product_program`` is not blank,
    which ``ShadowForm._merge_actions`` writes over the source form's load. A load of any other form is in no such
    class (``commtrack-on`` reads it)."""
    if _json(use) is None:
        return None
    form, loads = _shadow_loads_read(use)
    if form is None:
        return False
    return any(_shows_product_stock(load) for load in loads)


def schedule_enabled(use, manifest):
    """``forms-and-case-writes/advancedform-schedule-with-enabled-true-visits-transition``: a form's visit schedule
    that is on. ``FormSchedule.enabled`` is true where the schedule leaves it out
    (``models/forms.py::FormSchedule``), and every reader of the schedule tests it (``xform.py``'s scheduler blocks,
    ``form.schedule.enabled``), so a schedule HQ writes on every new advanced or mirror form, ``enabled`` false, is
    the INERT class beside it. A use of a key inside the schedule (its visits, its conditions) is read in the
    schedule it sits in; a value of ``enabled`` that is no truth value, which HQ's model refuses as it wraps the
    app, is not settled."""
    at = _json(use)
    if at is None:
        return None
    schedule = at.value if at.key == "schedule" else at.nearest("FormSchedule")
    if not isinstance(schedule, dict):
        return None
    enabled = schedule.get("enabled", True)
    return enabled if isinstance(enabled, bool) else None


def _reads_through(load, opens):
    """Whether a source form's XForm reads or writes through a load: its preloads, its ``case_properties``, its
    close, or an open action's index to its tag (``xform.py::_create_casexml_advanced``)."""
    tag = load.get("case_tag")
    if load.get("preload") or load.get("case_properties") or _active({"condition": load.get("close_condition")}):
        return True
    return bool(tag) and any(
        index.get("tag") == tag
        for action in opens
        for index in action.get("case_indices") or []
        if isinstance(index, dict)
    )


def basic_or_shadow_parent(use, manifest):
    """``forms-and-case-writes/shadow-parent-form-id-naming-a-basic-form-or-another-shadowform``: a shadow form whose
    ``shadow_parent_form_id`` names a basic form or another shadow form, which HQ's form settings never offer
    (``ShadowForm.get_shadow_parent_options`` lists advanced forms alone). A parent the app does not hold is
    ``shadow-parent-form-id-missing-or-dangling``'s; a use of any other form is in no such class."""
    at, form = _form(use)
    if form is None:
        return None
    if form.get("doc_type") != "ShadowForm":
        return False
    parent = at.app.forms_by_id.get(form.get("shadow_parent_form_id"))
    return parent is not None and parent.get("doc_type") in ("Form", "ShadowForm")


def shadow_parent_tag_not_repeated(use, manifest):
    """``forms-and-case-writes/a-parent-load-tag-not-repeated-in-extra-actions-where-the-parent``: a mirror form
    whose ``extra_actions`` leave out the tag of a source form's load the source XForm reads or writes through
    (``_reads_through``): ``ShadowForm._merge_actions`` keeps only the loads ``extra_actions`` names, so that tag's
    datum is gone. A use of any other form is in no such class; a mirror whose source form the app does not hold
    leaves it open."""
    at = _json(use)
    if at is None:
        return None
    form, _ = _shadow_loads_read(use)
    if form is None:
        return False
    source = at.app.forms_by_id.get(form.get("shadow_parent_form_id"))
    if source is None:
        return None
    repeated = {load.get("case_tag") for load in _shadow_extra_loads(form)}
    loads, opens = _advanced_lists(source)
    return any(load.get("case_tag") not in repeated and _reads_through(load, opens) for load in loads)


def update_never_followup_alone(use, manifest):
    """``forms-and-case-writes/update-case-condition-never-on-a-follow-up-with-no-other-active``:
    ``update_case.condition: never`` on a follow-up whose ``Form.active_actions`` hold nothing else, outside
    a multi-select or data-registry-loading module."""
    at, form = _form(use)
    if form is None:
        return None
    if not _in_actions(at, form, "update_case"):
        return False
    if _requires(form) != "case" or _condition(_actions(form).get("update_case")) != "never":
        return False
    module = at.app.module_of(form) or {}
    if ((module.get("case_details") or {}).get("short") or {}).get("multi_select"):
        return False
    if (module.get("search_config") or {}).get("data_registry"):
        return None  # a data-registry-loading module also reads its workflow, which this does not settle
    # Form.active_actions on a follow-up: a FormAction is active by its condition, a PreloadAction by its preload.
    actions = _actions(form)
    if any(_active(actions.get(name)) for name in ("close_case", "usercase_update")):
        return False
    if any((actions.get(name) or {}).get("preload") for name in ("case_preload", "usercase_preload", "load_from_form")):
        return False
    return not any(_active(subcase) for subcase in _subcases(form))


# The update keys HQ's Case Management tab accepts as index segments (case_config_ui.js::caseProperty.validate).
INDEX_SEGMENTS = frozenset({"parent", "host"})


def unrecognized_index_key(use, manifest):
    """``forms-and-case-writes/update-key-with-any-other-index-segment-or-user-where-the``: an update key whose
    index segments are not each ``parent`` or ``host``; one through ``user`` depends on the project space's
    usercase access, which the export does not carry (None)."""
    at, form = _form(use)
    if form is None:
        return None
    if not _in_actions(at, form, "update_case") or not _writes_own_update(_actions(form).get("update_case")):
        return False
    keys = list((_actions(form).get("update_case") or {}).get("update") or {})
    unsure = False
    for key in keys:
        segments = str(key).split("/")[:-1]
        if any(segment not in INDEX_SEGMENTS | {"user"} for segment in segments):
            return True
        unsure = unsure or "user" in segments
    return None if unsure else False


def index_key_on_opened_case(use, manifest):
    """``forms-and-case-writes/an-update-key-with-an-index-segment-on-a-form-that-opens-its``: an update key
    with an index segment on a form that opens its case."""
    at, form = _form(use)
    if form is None:
        return None
    if not _in_actions(at, form, "update_case") or not _active(_actions(form).get("open_case")):
        return False
    if not _writes_own_update(_actions(form).get("update_case")):
        return False
    return any("/" in str(key) for key in (_actions(form).get("update_case") or {}).get("update") or {})


def usercase_preload_other(use, manifest):
    """``forms-and-case-writes/any-other-usercase-preload``: a ``usercase_preload`` the row above does not hold,
    read where Nova's reader draws the line (``caseManagement/preloads.ts``): beside an active ``usercase_update``
    that writes at least one property, the row above holds a load whose every path names a question of the form
    outside any repeat and whose every property a worker-record read spells (``_usercase_read``); any other load
    is in this class. A path naming a node whose name Nova's own generated nodes take (``nova_``) is left open:
    Nova's reader tells its own node from an author's by printing it again, which the export does not settle."""
    at, form = _form(use)
    if form is None:
        return None
    if not _in_actions(at, form, "usercase_preload"):
        return False
    preload = (_actions(form).get("usercase_preload") or {}).get("preload") or {}
    if not preload:
        return False
    update = _actions(form).get("usercase_update") or {}
    if not (_active(update) and update.get("update")):
        return True
    if any(_usercase_read(property_name) is None for property_name in preload.values()):
        return True
    xform = at.app.xform(form)
    if xform is None:
        return None
    verdicts = {_usercase_question(xform, path) for path in preload}
    if False in verdicts:
        return True
    return None if None in verdicts else False


def source_only_record_load(use, manifest):
    """``forms-and-case-writes/a-source-only-record-load-with-no-equivalent-editable-initial-value``: a record load
    Nova can hold neither as an ordered opening assignment nor as the question's own default, read where Nova's
    reader draws the line on a read of the app as it stands (``caseManagement/preloads.ts``,
    ``advancedActions.ts::readLoadPreloads``). A ``usercase_preload`` the next row holds (beside an active
    ``usercase_update`` that writes, each path a question outside any repeat, each property a worker-record read
    spells) into a question that takes no default value: a Hidden Value its bind calculates, or a group or
    repeat. And a ``case_preload`` or load ``preload`` whose property spells, with its trailing newline, a case
    child the plain spelling of which HQ's build refuses (``_unemittable``), which no assignment can name: into
    a question taking no default value, or (a ``case_preload``) through an index other than ``parent``, or (a
    load) in a repeat or through any index. A label is the picker's row, and a repeat a ``case_preload`` fills
    none of, so neither is this class. Which load an earlier read of the app had already folded into a default is
    the history of a bring-in, not the export's; on a read of the export as it stands the reader holds every
    other load as an assignment. A path naming a node Nova's generated nodes take (``nova_``) is left open, as
    in ``usercase_preload_other``."""
    at, form = _form(use)
    if form is None:
        return None
    actions = _actions(form)
    load = at.nearest("LoadUpdateAction")
    if load is not None:
        preload = load.get("preload") or {}
        kind = "load"
    elif _in_actions(at, form, "usercase_preload"):
        preload = (actions.get("usercase_preload") or {}).get("preload") or {}
        kind = "usercase"
    elif _in_actions(at, form, "case_preload"):
        preload = (actions.get("case_preload") or {}).get("preload") or {}
        kind = "own"
    else:
        return False
    if not isinstance(preload, dict) or not preload:
        return False
    xform = at.app.xform(form)
    if xform is None:
        return None
    if kind == "usercase":
        update = actions.get("usercase_update") or {}
        if not (_active(update) and update.get("update")):
            return False
        if any(_usercase_read(property_name) is None for property_name in preload.values()):
            return False
        verdicts = {_usercase_question(xform, path) for path in preload}
        if False in verdicts:
            return False
        if None in verdicts:
            return None
        defaults = {_takes_no_default(xform, _absolute(xform, path)) for path in preload}
        return True if True in defaults else None if None in defaults else False
    unsure = False
    for path, property_name in preload.items():
        if not isinstance(property_name, str) or not _unemittable(property_name):
            continue
        absolute = _absolute(xform, path)
        if absolute is None or xform.node(absolute) is None or _is_label(xform, absolute):
            continue
        *indices, _name = property_name[:-1].split("/")
        if kind == "own":
            if xform.in_repeat(absolute):
                continue
            if any(index != "parent" for index in indices):
                return True
        elif indices or xform.in_repeat(absolute):
            return True
        verdict = _takes_no_default(xform, absolute)
        if verdict:
            return True
        unsure = unsure or verdict is None
    return None if unsure else False


def _unemittable(property_name):
    """Whether a preloaded property spells, with the one trailing newline HQ's grammar admits, a case child Nova
    names (``preloads.ts::preloadReadOf``) whose plain spelling HQ's build refuses
    (``preloads.ts::hqBuildRefusesProperty``, ``name`` for ``case_name``): no opening assignment can spell it."""
    if not property_name.endswith("\n") or HQ_PROPERTY_PATH.fullmatch(property_name) is None:
        return False
    name = property_name[:-1].split("/")[-1]
    if name not in CASE_CHILD_ELEMENTS and (name in ("name", "owner_id") or name in HQ_CASE_RESERVED_WORDS):
        return False
    plain = "name" if name == "case_name" else name
    return HQ_PROPERTY_PATH.fullmatch(plain) is None or plain in HQ_CASE_RESERVED_WORDS


def _absolute(xform, path):
    """A preload path as the absolute path of the main instance's node it names, or None."""
    if not isinstance(path, str) or not path or xform.data_root is None:
        return None
    root = f"/{_local(xform.data_root)}"
    if path.startswith("/"):
        return path if path.startswith(f"{root}/") else None
    return f"{root}/{path}"


def _takes_no_default(xform, path):
    """Whether a question takes no default value Nova can give it (``preloads.ts::holdsDefault``): a group or a
    repeat, or a node no control names whose bind calculates it (a Hidden Value). None for a node whose name
    Nova's generated nodes take."""
    node = xform.node(path) if path else None
    if node is None or isinstance(node, tuple):
        return None
    if _local(node).startswith("nova_"):
        return None
    controls = xform.question_controls(path)
    if controls:
        return _local(controls[0]) in ("group", "repeat")
    bind = xform.bind(path)
    return bind is not None and bind.get("calculate") is not None


def _usercase_read(property_name):
    """The worker-case element a ``usercase_preload`` of ``property_name`` reads where a worker-record read prints
    it, else None (``preloads.ts::usercaseRead``): HQ's build refuses the property outside its grammar or in its
    reserved words (``helpers/validators.py::IndexedFormBaseValidator.check_case_properties``); a path through an
    index reads an ancestor of the worker's case; ``owner_id`` is the case's attribute; a name with the one trailing
    newline HQ's grammar admits reads the element of the name without it, which Nova names only where HQ's build
    reads the name so without the newline or the element is one of every case's (``preloads.ts::preloadReadOf``);
    and Nova's worker-record read spells only ``SESSION_USER_FIELD``'s names."""
    if not isinstance(property_name, str) or HQ_PROPERTY_PATH.fullmatch(property_name) is None:
        return None
    newline = property_name.endswith("\n")
    *indices, name = (property_name[:-1] if newline else property_name).split("/")
    if not newline and name in HQ_CASE_RESERVED_WORDS:
        return None
    if newline and name not in CASE_CHILD_ELEMENTS and (name in ("name", "owner_id") or name in HQ_CASE_RESERVED_WORDS):
        return None
    if not newline and name == "name":
        name = "case_name"
    if indices or name == "owner_id":
        return None
    return name if name == "case_name" or SESSION_USER_FIELD.fullmatch(name) else None


def _usercase_question(xform, path):
    """Whether a ``usercase_preload`` path names a question of the form outside any repeat, as Nova's reader reads
    one (``preloads.ts::fieldAt``, ``basicActions.ts::repeatOfField``): a node of the main instance under its data
    root, by its absolute path or its path from the root, that no Save to Case block, case block or meta block
    holds, and that no repeat holds; a repeat itself stands outside any repeat but its own. None for a node whose
    name Nova's generated nodes take, which Nova's reader reads as one of its own only where printing it again
    gives the node."""
    if not isinstance(path, str) or not path or xform.data_root is None:
        return False
    root = f"/{_local(xform.data_root)}"
    if path.startswith("/"):
        if not path.startswith(f"{root}/"):
            return False
        absolute = path
    else:
        absolute = f"{root}/{path}"
    node = xform.nodes.get(absolute)
    if node is None or isinstance(node, tuple) or xform.holder(node) is not None:
        return False
    if any(absolute.startswith(f"{repeat}/") for repeat in xform.repeat_paths):
        return False
    return None if _local(node).startswith("nova_") else True


def multi_select_top_level(use, manifest):
    """``forms-and-case-writes/case-preload-into-a-question-outside-any-repeat-in-a-multi-select-module``: a
    ``case_preload`` into a question outside any repeat, in a multi-select module that is neither a child
    menu nor under a parent selection."""
    at, form = _form(use)
    if form is None:
        return None
    if not _in_actions(at, form, "case_preload"):
        return False
    preload = (_actions(form).get("case_preload") or {}).get("preload") or {}
    if not preload or _requires(form) != "case":
        return False
    module = at.app.module_of(form) or {}
    if not ((module.get("case_details") or {}).get("short") or {}).get("multi_select"):
        return False
    if module.get("root_module_id") or (module.get("parent_select") or {}).get("active"):
        return False
    xform = at.app.xform(form)
    if xform is None:
        return None
    return any(not xform.in_repeat(path) for path in preload)


def _computed(xform, path):
    """Whether a node's value or relevance is computed: it, or a node above it, has a bind with a calculate or
    a relevance condition (a path whose text names no node is taken as computed)."""
    if path not in xform.nodes:
        return True
    while path:
        bind = xform.bind(path)
        if bind is not None and (bind.get("calculate") is not None or bind.get("relevant") is not None):
            return True
        path = path.rsplit("/", 1)[0] if path.count("/") > 1 else ""
    return False


def _reads_form(tree, context):
    """Whether an expression reads a node of the form's own data: a path from the root or ``current()``, or
    one from the context node where that is the form's (``context``: ``form``; inside a path through another
    instance it is that instance's)."""
    kind = tree[0]
    if kind == "path":
        root = tree[1]
        if root in ("absolute", "call:current"):
            return True
        if root == "relative" and context == "form":
            return True
        inner = "instance" if root.startswith("instance:") else context
        return any(_reads_form(predicate, inner) for predicate in tree[3])
    if kind == "binary":
        return _reads_form(tree[2], context) or _reads_form(tree[3], context)
    if kind == "negative":
        return _reads_form(tree[1], context)
    if kind == "call":
        return tree[1] == "current" or any(_reads_form(argument, context) for argument in tree[2])
    return False


def _quoted(text):
    """``text`` without the one pair of like quotes around it, as Vellum's ``parseBindElement`` strips a case
    type's (``/^(['"])(.*)\\1$/``); ``text`` itself where it is no such literal."""
    if len(text) >= 2 and text[0] in "'\"" and text[-1] == text[0]:
        return text[1:-1]
    return text


def _property_name(text):
    """Whether a bind's last step names a case property Vellum reads (``[\\w-]+``)."""
    return bool(text) and all(character.isalnum() or character in "_-" for character in text)


def vellum_case_references(xform):
    """What Vellum computes for a form's ``case_references_data.save`` from its SaveToCase blocks
    (``logic.js::LogicManager.caseReferences``, ``saveToCase.js::parseDataNode``, ``parseBindElement``,
    ``handleMugParseFinish`` and ``getCaseSaveData``), by each block's data path, ``doc_type`` aside:

    1. one entry per data element carrying ``vellum:role="SaveToCase"``, in document order;
    2. the type selected by the editor, or an explicitly empty type when
       the editor saved the create using expression mode. The formula can
       be a quoted literal on that first save;
    3. ``create`` and ``close`` where a ``create`` or a ``close`` lies anywhere below one of the block's children;
    4. each bind of ``<block>/case/create/<name>`` or ``<block>/case/update/<name>``, in document order, its
       ``case_type``, ``case_name`` and ``owner_id`` create binds read apart;
    5. ``properties``: for a block that creates, the create binds' names then the update binds', each once,
       then ``case_type`` where the type is set or an expression, ``case_name`` and ``owner_id`` where their
       binds hold a ``calculate``; for any other block, the update binds' names, each once.
    """
    found = {}
    binds = list(xform.model.iterfind(f"{{{XFORMS}}}bind")) if xform.model is not None else []
    for node in xform.save_to_case:
        path = xform.paths[node]
        # saveToCase.js::parseDataNode reads both as $node.children().find(...): anywhere below a child.
        creates = node.find(f"*//{{{CASE}}}create") is not None
        closes = node.find(f"*//{{{CASE}}}close") is not None
        declared_type = node.get(f"{{{VELLUM}}}case_type")
        case_type = declared_type or ""
        type_expression = False
        named = {"create": [], "update": []}
        case_name = owner_id = None
        for bind in binds:
            nodeset = (bind.get("nodeset") or "").strip()
            for action, names in named.items():
                prefix = f"{path}/case/{action}/"
                name = nodeset[len(prefix) :] if nodeset.startswith(prefix) else ""
                if not _property_name(name):
                    continue
                calculate = bind.get("calculate")
                if action == "create" and name == "case_type":
                    text = calculate or ""
                    stripped = _quoted(text)
                    if stripped and (declared_type == "" or stripped == text):
                        type_expression, case_type = True, ""
                    elif stripped:
                        case_type = stripped
                elif action == "create" and name == "case_name":
                    case_name = calculate
                elif action == "create" and name == "owner_id":
                    owner_id = calculate
                else:
                    names.append(name)
        if creates:
            properties = list(dict.fromkeys(named["create"] + named["update"]))
            if case_type or type_expression:
                properties.append("case_type")
            if case_name:
                properties.append("case_name")
            if owner_id:
                properties.append("owner_id")
        else:
            properties = list(dict.fromkeys(named["update"]))
        found[path] = {
            "case_type": case_type,
            "properties": [name for name in properties if name],
            "create": creates,
            "close": closes,
        }
    return found


def menu_layout_outside_choices(use, manifest):
    at = _json(use)
    if at is None:
        return None
    if at.key == "use_grid_menus":
        return not isinstance(at.value, bool)
    if at.key == "grid_form_menus":
        return at.value not in ("none", "all", "some")
    if at.key == "display_style":
        return at.value not in ("list", "grid")
    return False


def repeated_android_app(use, manifest):
    at = _json(use)
    if at is None or use.key != "setting:features.dependencies":
        return None
    choices = (manifest.items.get(use.key) or {}).get("values") or []
    value = ((at.app.doc.get("profile") or {}).get("features") or {}).get("dependencies")
    return isinstance(value, list) and all(isinstance(item, str) and item in choices for item in value) and len(set(value)) < len(value)


def setting_outside_choices(use, manifest):
    """``application-and-settings/profile-properties-or-features-dependencies-value-outside-its``: a stored
    setting whose value is none of the setting's own choices (the ``values`` of its ``setting:properties.<key>``
    item, ``commcare-profile-settings.yml``), which HQ's settings page marks an error
    (``commcare_settings.js``, ``widgets.select.valueIsLegal``). The number ``10`` HQ's own save stores for the
    GPS accuracy is the row before's (``within-choices-or-numeric-10``), so it is no use of this class. A custom
    property is no setting the page shows; a feature, and a use outside an app JSON, the export leaves open."""
    at = _json(use)
    if at is None:
        return None
    if use.key == "setting:features.dependencies":
        choices = (manifest.items.get(use.key) or {}).get("values") or []
        value = ((at.app.doc.get("profile") or {}).get("features") or {}).get("dependencies")
        return not (
            isinstance(value, list)
            and all(isinstance(item, str) and item in choices for item in value)
        )
    if not use.key.startswith("setting:properties."):
        return None
    if "/custom_properties/" in use.where:
        return False
    name = use.key.removeprefix("setting:properties.")
    choices = (manifest.items.get(use.key) or {}).get("values")
    if not choices:
        return None
    value = (((at.app.doc.get("profile") or {}).get("properties")) or {}).get(name)
    if name == "cc-gps-auto-capture-accuracy" and value == 10 and not isinstance(value, bool):
        return False
    return value not in [str(choice) for choice in choices]


def save_differing_from_vellum(use, manifest):
    """``forms-and-case-writes/case-references-data-save-differing-from-that-computation``:
    ``case_references_data.save`` other than what Vellum computes from the form's SaveToCase blocks
    (``vellum_case_references``), compared key by key with each reference's ``doc_type`` aside: a difference is
    in the class, equality is not."""
    at, form = _form(use)
    if form is None:
        return None
    save = ((form.get("case_references_data") or {}).get("save")) or {}
    xform = at.app.xform(form)
    if xform is None:
        return None
    if not isinstance(save, dict):
        return True
    stored = {
        key: {name: value for name, value in reference.items() if name != "doc_type"}
        if isinstance(reference, dict)
        else reference
        for key, reference in save.items()
    }
    return stored != vellum_case_references(xform)


def own_case_condition_not_offered_or_quoted(use, manifest):
    """``forms-and-case-writes/a-basic-form-s-own-case-s-close-or-open-condition-on-another``: a basic form's
    own case's open or close condition (``if``) on a question the picker does not offer (other than a
    select, single select, hidden value or label outside repeats), or whose answer starts or ends with a
    quote mark. Read on the action a use sits in, else on both (``_actions_holding``)."""
    at, form = _form(use)
    if form is None:
        return None
    if (form.get("doc_type") or "Form") != "Form" or not _in_actions(at, form, "open_case", "close_case"):
        return False
    xform = at.app.xform(form)
    for name in _actions_holding(at, form, "open_case", "close_case"):
        condition = (_actions(form).get(name) or {}).get("condition") or {}
        if condition.get("type") != "if":
            continue
        answer = condition.get("answer") or ""
        if answer[:1] in ("'", '"') or answer[-1:] in ("'", '"'):
            return True
        if xform is None:
            return None
        if not _picker_offers(xform, condition.get("question"), repeats=False):
            return True
    return False


def _picker_offers(xform, path, *, repeats):
    """Whether HQ's condition picker offers a question: a select, single select, hidden value (a calculated
    node no control names) or label (``case_config_ko_templates.html`` ``case-config:condition``), outside
    repeats unless the transaction takes them."""
    if not path:
        return False
    if not repeats and xform.in_repeat(path):
        return False
    controls = xform.question_controls(path)
    if controls:
        return _local(controls[0]) in ("select", "select1", "trigger")
    bind = xform.bind(path)
    return xform.node(path) is not None and bind is not None and bind.get("calculate") is not None


def subcase_or_advanced_condition_not_offered(use, manifest):
    """``forms-and-case-writes/a-subcase-or-advanced-action-condition-on-a-question-the-picker``: a child
    case's condition or close condition on a question the picker does not offer. Read on the condition a use sits
    on or in (``_use_conditions``), else on each condition of the child case it sits in, else on every child
    case's."""
    at, form = _form(use)
    if form is None:
        return None
    if not _in_actions(at, form, "subcases"):
        return False
    xform = at.app.xform(form)
    subcase = at.nearest("OpenSubCaseAction")
    for each in [subcase] if subcase is not None else _subcases(form):
        own = _use_conditions(at, form) if subcase is not None else None
        for slot in ("condition", "close_condition"):
            condition = each.get(slot) or {}
            if own is not None and not any(condition is one for one in own):
                continue
            if condition.get("type") != "if":
                continue
            if xform is None:
                return None
            if not _picker_offers(xform, condition.get("question"), repeats=bool(each.get("repeat_context"))):
                return True
    return False


def answer_with_apostrophe(use, manifest):
    """``forms-and-case-writes/an-open-close-child-case-or-advanced-action-condition-with``: an action
    condition with operator ``=`` or ``selected`` whose answer holds ``'`` (``XForm.action_relevance`` writes
    it unescaped). Read on the condition a use sits on or in, else on the conditions of the action it sits in,
    else on every condition of the form (``_use_conditions``)."""
    at, form = _form(use)
    if form is None:
        return None
    conditions = _use_conditions(at, form)
    return any(
        (each.get("type") == "if")
        and (each.get("operator") or "=") in ("=", "selected")
        and "'" in (each.get("answer") or "")
        for each in conditions
    )


def _actions_holding(at, form, *names):
    """Which of a form's actions named ``names`` a use sits in (on its slot of the form's ``actions``, or inside
    it): that one, or all of them for a use on the form or on its ``actions`` as a whole, which hold every
    action."""
    actions = _actions(form)
    for name in names:
        action = actions.get(name)
        if action is not None and (at.value is action or any(value is action for _, value in at.scope)):
            return (name,)
    return names


def _action_conditions(action):
    return [action[key] for key in ("condition", "close_condition") if isinstance(action.get(key), dict)]


def _use_conditions(at, form):
    """The conditions a use reads: the condition it sits on or in, else those of the action it sits on or in
    (its ``condition`` and a child case's ``close_condition``), else every one of the form's (``_conditions``)."""
    condition = at.nearest("FormActionCondition")
    if condition is not None:
        return [condition]
    if at.key in ("condition", "close_condition") and isinstance(at.value, dict):
        return [at.value]
    actions = _actions(form)
    held = [actions[name] for name in ("open_case", "close_case", "update_case") if isinstance(actions.get(name), dict)]
    held += [subcase for subcase in _subcases(form) if isinstance(subcase, dict)]
    for action in held:
        if at.value is action or any(value is action for _, value in at.scope):
            return _action_conditions(action)
    return list(_conditions(form))


def _conditions(form):
    actions = _actions(form)
    for name in ("open_case", "close_case", "update_case"):
        if isinstance(actions.get(name), dict):
            yield actions[name].get("condition") or {}
    for subcase in _subcases(form):
        yield subcase.get("condition") or {}
        yield subcase.get("close_condition") or {}


def question_not_offered_by_picker(use, manifest):
    """``forms-and-case-writes/a-case-write-name-or-preload-on-a-question-the-picker-does-not``: a basic
    form's case write, name or preload on a label, or on a repeat question for its own case or the usercase
    (``case_config_utils.js::getQuestions``), or a child case's on a question in another repeat than its own
    (``case_config_ui.js``: "Inside the wrong repeat!"); in an advanced form, a load's write or preload on a
    repeat question, or an open action's name or write on a question in another repeat than its own
    (``_advanced_write_not_offered``). Read on the write or preload a use sits on, else on every one of the
    form's."""
    at, form = _form(use)
    if form is None:
        return None
    doc_type = form.get("doc_type") or "Form"
    if doc_type not in ("Form", "AdvancedForm"):
        return None
    xform = at.app.xform(form)
    if xform is None:
        return None
    if doc_type == "AdvancedForm":
        return _advanced_write_not_offered(at, form, xform)
    subcase = at.nearest("OpenSubCaseAction")
    written = at.nearest("ConditionalCaseUpdate")
    preload = at.nearest("PreloadAction")
    if subcase is not None:
        return _child_write_not_offered(xform, subcase, written)
    if written is not None:
        return _own_write_not_offered(xform, written.get("question_path"))
    if preload is not None:
        return any(_preload_not_offered(xform, path) for path in preload.get("preload") or {})
    actions = _actions(form)
    own = [
        update.get("question_path") if isinstance(update, dict) else None
        for name in ("update_case", "usercase_update")
        for update in ((actions.get(name) or {}).get("update") or {}).values()
    ]
    open_name = (actions.get("open_case") or {}).get("name_update") or {}
    own.append(open_name.get("question_path") if isinstance(open_name, dict) else None)
    preloads = list((actions.get("case_preload") or {}).get("preload") or {})
    return (
        any(_own_write_not_offered(xform, path) for path in filter(None, own))
        or any(_preload_not_offered(xform, path) for path in preloads)
        or any(_child_write_not_offered(xform, each, None) for each in _subcases(form))
    )


def _advanced_write_not_offered(at, form, xform):
    """An advanced form's write or preload a use sits on (else every one of the action it sits in, else of the
    form's), on a question the advanced picker does not offer. That picker offers labels and, where its action
    takes repeats, repeat questions (``advanced/case_config_ui.js::getQuestions`` excludes no trigger, and
    ``case-config:case-properties:question`` passes the action's ``allow.repeats()``): a load takes none
    (``advanced/actions.js::loadUpdateAction``), so its write or preload on a repeat question is not offered; an
    open action takes them, and its name or write on a question in another repeat than its own is marked "Inside
    the wrong repeat!" (``advanced/case_properties.js``)."""
    loads, opens = _advanced_lists(form)
    held = at.nearest(*ADVANCED_ACTIONS)
    written = at.nearest("ConditionalCaseUpdate")
    for action in [held] if held is not None else [*loads, *opens]:
        load = _is_load(action, loads)
        if written is not None:
            paths = [written.get("question_path")]
        else:
            slots = ("case_properties", "preload") if load else ("name_update", "case_properties")
            if at.owner is action and at.key in slots:
                slots = (at.key,)
            paths = [path for slot in slots for path in _advanced_slot_paths(action, slot)]
        paths = [path for path in paths if path]
        if load and any(xform.in_repeat(path) for path in paths):
            return True
        context = action.get("repeat_context") or ""
        if not load and any(_innermost_repeat(xform, path) not in ("", context) for path in paths):
            return True
    return False


def _advanced_slot_paths(action, slot):
    """The question paths one slot of an advanced action names: a name's, each write's, or each preload's (a
    preload maps a question path to a property)."""
    value = action.get(slot)
    if slot == "name_update":
        return [value.get("question_path")] if isinstance(value, dict) else []
    if slot == "preload":
        return list(value or {})
    return [update.get("question_path") for update in (value or {}).values() if isinstance(update, dict)]


def _own_write_not_offered(xform, path):
    return bool(path) and (xform.in_repeat(path) or _is_label(xform, path))


def _preload_not_offered(xform, path):
    """A basic form's preload on a label outside any repeat. A preload into a repeat question is the INERT class
    ``forms-and-case-writes/case-preload-into-a-question-inside-a-repeat`` (HQ's ``xforms-ready`` load runs before
    any row exists, ``XForm.add_case_preloads``), as Nova's reader reads it before it reads a label
    (``caseManagement/preloads.ts``)."""
    return bool(path) and not xform.in_repeat(path) and _is_label(xform, path)


def _child_write_not_offered(xform, subcase, written):
    context = subcase.get("repeat_context") or ""
    if written is not None:
        paths = [written.get("question_path")]
    else:
        paths = [
            update.get("question_path")
            for update in (subcase.get("case_properties") or {}).values()
            if isinstance(update, dict)
        ]
        name = subcase.get("name_update") or {}
        paths.append(name.get("question_path") if isinstance(name, dict) else None)
    for path in filter(None, paths):
        if _is_label(xform, path):
            return True
        innermost = max((r for r in xform.repeat_paths if path.startswith(f"{r}/")), key=len, default="")
        if innermost and innermost != context:
            return True
    return False


def _is_label(xform, path):
    controls = xform.question_controls(path)
    return bool(controls) and _local(controls[0]) == "trigger"


def basic_owner_from_root_datetime(use, manifest):
    """A basic Followup sets the case owner from one root DateTime answer."""
    at, form = _form(use)
    if form is None:
        return None
    actions = _actions(form)
    action = actions.get("update_case") or {}
    module = at.nearest(*MODULES)
    if (form.get("doc_type") != "Form" or _requires(form) != "case"
            or (action.get("condition") or {}).get("type") != "always"
            or _active(actions.get("close_case")) or module is None or _multi_select(module)
            or not _in_actions(at, form, "update_case")):
        return False
    owner = (action.get("update") or {}).get("owner_id")
    if not isinstance(owner, dict) or owner.get("update_mode") != "always":
        return False
    update = at.nearest("ConditionalCaseUpdate")
    if update is not None and update is not owner:
        return False
    path = owner.get("question_path") or ""
    if not path.startswith("/data/") or path.count("/") != 2:
        return False
    xform = at.app.xform(form)
    if xform is None:
        return None
    bind = xform.bind(path)
    controls = xform.question_controls(path)
    return (bind is not None and _vellum_type(bind.get("type") or "") == "datetime"
            and len(controls) == 1 and _local(controls[0]) == "input")


def upload_question(use, manifest):
    """``forms-and-case-writes/update-from-an-upload-question-attachment-mode``: an update from an
    ``<upload>`` question (attachment mode)."""
    at, form = _form(use)
    if form is None:
        return None
    if not _in_actions(at, form, "update_case") or not _writes_own_update(_actions(form).get("update_case")):
        return False
    xform = at.app.xform(form)
    written = at.nearest("ConditionalCaseUpdate")
    paths = [
        update.get("question_path")
        for update in (
            [written] if written is not None else (_actions(form).get("update_case") or {}).get("update", {}).values()
        )
        if isinstance(update, dict)
    ]
    if not any(paths):
        return False
    if xform is None:
        return None
    return any(
        any(_local(control) == "upload" for control in xform.question_controls(path)) for path in filter(None, paths)
    )


def own_case_type_where_same_type_unindexed(use, manifest):
    """``forms-and-case-writes/subcase-of-the-module-s-own-case-type-in-a-project-space-with``: a child case of
    the module's own case type, sent to a project space with DONT_INDEX_SAME_CASETYPE on, where HQ's build
    writes no index from the child to the case the form updates (``xform.py::XForm._create_casexml``:
    ``index_same_casetype``). The flag is the project space's, which the export does not carry, so the class
    reads the configurations the app was sent under (``App.configurations``): a child of another type is not
    in the class, one of the module's own type is where a configuration turns the flag on, and None where the
    reading names no configuration. Nova's publish requires the flag off for such a child (its verdict's
    ``flagsOff``), so no checked configuration of a corpus export turns it on."""
    at, form = _form(use)
    if form is None:
        return None
    if not _in_actions(at, form, "subcases"):
        return False
    module = at.app.module_of(form) or {}
    subcase = at.nearest("OpenSubCaseAction")
    same = any(
        each.get("case_type") == module.get("case_type")
        for each in ([subcase] if subcase is not None else _subcases(form))
    )
    if not same:
        return False
    configurations = at.app.configurations
    if configurations is None:
        return None
    return any(DONT_INDEX_SAME_CASETYPE in configuration.flags for configuration in configurations)


def multi_select_case_sharing_without_owner(use, manifest):
    """``forms-and-case-writes/subcases-on-such-a-form-in-an-app-that-shares-cases-where-a``: child cases on a
    multi-select or data-registry-loading follow-up that opens no case, in an app that shares cases
    (``case_sharing``), where a child case writes no ``owner_id``."""
    at, form = _form(use)
    if form is None:
        return None
    if not _in_actions(at, form, "subcases"):
        return False
    subcases = [subcase for subcase in _subcases(form) if _active(subcase)]
    if not subcases or not at.app.doc.get("case_sharing"):
        return False
    module = at.app.module_of(form) or {}
    multi = bool(((module.get("case_details") or {}).get("short") or {}).get("multi_select"))
    if not multi or _active(_actions(form).get("open_case")):
        return False
    return any("owner_id" not in (subcase.get("case_properties") or {}) for subcase in subcases)


def _select_chain(app, module):
    """The case selections a basic menu's case form asks for, outermost first, each ``(session variable, case
    type)`` (``suite_xml/utils.py::get_select_chain_with_sessions``, ``get_select_chain_meta``): the menu's own
    ``case_id``, then one more for each parent selection, ``case_id_<type>`` for an other-relation parent of the
    same case type and ``parent_id``, ``parent_parent_id`` and so on otherwise. None where a step is not followed
    here: a several-case list, a lookup-table selection (``get_datum_meta_module`` adds a datum for it), or a
    parent menu the app does not hold or that repeats."""
    if _multi_select(module) or (module.get("fixture_select") or {}).get("active"):
        return None
    chain = [("case_id", module.get("case_type"))]
    seen = {module.get("unique_id")}
    child = module
    while (child.get("parent_select") or {}).get("active"):
        select = child["parent_select"]
        parent = app.modules_by_id.get(select.get("module_id"))
        if parent is None or parent.get("unique_id") in seen:
            return None
        if _multi_select(parent) or (parent.get("fixture_select") or {}).get("active"):
            return None
        other = select.get("relationship", "parent") is None
        if other and parent.get("case_type") == child.get("case_type"):
            variable = f"case_id_{child.get('case_type')}"
        else:
            variable = "parent_" * len(chain) + "id"
        chain.append((variable, parent.get("case_type")))
        seen.add(parent.get("unique_id"))
        child = parent
    return list(reversed(chain))


def _advanced_selection_datums(app, module, target):
    """The datums HQ's link editor offers for an advanced target form (``get_datums_meta_for_form_generic``, which
    for an advanced form reads ``get_datum_meta_assertions_advanced``): each load that asks for a selection (one
    selected in a mode of its own asks for none), under its id once HQ aligns it to its root
    (``_aligned_load_datums``). None where a load chooses from a lookup table or shows CommCare Supply's product,
    or the root's datums are not followed here."""
    loads, _ = _advanced_lists(target)
    if any(_from_fixture(load) or load.get("show_product_stock") for load in loads):
        return None
    aligned = _aligned_load_datums(app, module, loads)
    if aligned is None:
        return None
    return {
        aligned[id(load)]
        for load in loads
        if not (_auto_selected(load) and load["auto_select"].get("mode"))
    }


def _selection_datums(app, link):
    """The ids of the datums HQ's link editor offers for a form link's target: an advanced target's
    (``_advanced_selection_datums``), or a basic target's (``_selection_datum_rows``); None where they are not
    followed here."""
    target = app.forms_by_id.get(link.get("form_id"))
    module = app.module_of(target) if target is not None else None
    if (
        target is not None
        and module is not None
        and module.get("doc_type") == "AdvancedModule"
        and target.get("doc_type") == "AdvancedForm"
        and not (module.get("search_config") or {}).get("data_registry")
    ):
        return _advanced_selection_datums(app, module, target)
    rows = _selection_datum_rows(app, link)
    return None if rows is None else {datum["id"] for datum in rows}


def _selection_datum_rows(app, link):
    """The datums, each ``{"id", "type"}``, HQ's link editor offers for a form link's target
    (``views/forms.py::_get_form_datums``: the
    target form's datums that require a selection, ``EntriesHelper.get_datums_meta_for_form_generic``), where
    the target is a form in a basic menu with no registry: for a form that requires a case, its menu's
    selections (``_select_chain``), none for one that does not, each renamed as HQ aligns a child menu's
    datums to its root's first form (``EntriesHelper.add_parent_datums``): a datum whose id a root datum holds
    becomes ``<id>_<case type>``, and the next datum takes the id of each root datum that asks for a selection
    where both load one case type. A search the menu offers changes none of them: its query is a datum that
    requires no selection, and the case it selects keeps its session variable
    (``EntriesHelper.add_remote_query_datums``, ``get_datum_meta_module``). None for any other target, whose
    datums need HQ's suite."""
    target = app.forms_by_id.get(link.get("form_id"))
    module = app.module_of(target) if target is not None else None
    if target is None or module is None or (module.get("doc_type") or "Module") != "Module":
        return None
    if (target.get("doc_type") or "Form") != "Form" or (module.get("search_config") or {}).get("data_registry"):
        return None
    datums = []
    if _requires(target) == "case":
        chain = _select_chain(app, module)
        if chain is None:
            return None
        # Each selection is an update_case datum (``get_datum_meta_module``), which the alignment may rename.
        datums = [{"id": variable, "type": case_type, "selects": True, "aligns": True} for variable, case_type in chain]
    actions = _actions(target)
    opens_case = _active(actions.get("open_case"))
    if opens_case:
        new = f"case_id_new_{module.get('case_type')}_0"
        datums.append({"id": new, "type": module.get("case_type"), "selects": False, "aligns": True})
    for position, subcase in enumerate(_subcases(target)):
        if _active(subcase) and not subcase.get("repeat_context"):
            number = position + 1 if opens_case else position
            new = f"case_id_new_{subcase.get('case_type')}_{number}"
            datums.append({"id": new, "type": subcase.get("case_type"), "selects": False, "aligns": True})
    if module.get("root_module_id"):
        root = app.modules_by_id.get(module.get("root_module_id"))
        parents = _root_selection_datums(app, root) if root is not None else None
        if parents is None:
            return None
        by_id = {datum["id"]: datum for datum in datums}
        remaining = list(datums)
        for parent, parent_type, parent_selects in parents:
            if parent in by_id:
                renamed = by_id[parent]
                renamed["id"] = f"{renamed['id']}_{renamed['type']}"
            if parent_selects and remaining:
                if remaining[0]["type"] == parent_type and remaining[0]["aligns"]:
                    remaining.pop(0)["id"] = parent
    return [datum for datum in datums if datum["selects"]]


def _blank(app, text):
    """Whether a datum's value is blank on every opening: no text, or one Core reads as an empty literal."""
    if not text or not text.strip():
        return True
    parsed = app.parsed(text)
    return (
        parsed is not None
        and "error" not in parsed
        and parsed["expressions"] == ["XPathStringLiteral"]
        and not parsed["functions"]
        and text.strip() in ("''", '""')
    )


def _source_datums(app, module, form):
    """The session datums of an ordinary form's entry in a basic menu, each ``(id, case type)``, in the order HQ's
    after-submit matching meets them (``workflow.py::WorkflowHelper.get_form_datums``): its menu's selections
    (``_select_chain``; a list that chooses several cases selects them as one ``selected_cases``), then a new case's
    for an active ``open_case`` of a form that requires none, then one per Case Management subcase outside a repeat
    (``entries.py::EntriesHelper.get_new_case_id_datums_meta``, ``forms.py::Form.session_var_for_action``). None where
    the menu's selections are not followed here."""
    if (module.get("doc_type") or "Module") != "Module" or (form.get("doc_type") or "Form") != "Form":
        return None
    if module.get("root_module_id") or (module.get("search_config") or {}).get("data_registry"):
        return None
    rows = []
    if _requires(form) == "case":
        if _multi_select(module):
            if (module.get("parent_select") or {}).get("active"):
                return None
            rows.append(("selected_cases", module.get("case_type")))
        else:
            chain = _select_chain(app, module)
            if chain is None:
                return None
            rows.extend(chain)
    actions = _actions(form)
    opens = _requires(form) == "none" and _active(actions.get("open_case"))
    if opens:
        rows.append((f"case_id_new_{module.get('case_type')}_0", module.get("case_type")))
    for position, subcase in enumerate(_subcases(form)):
        if not subcase.get("repeat_context"):
            number = position + 1 if opens else position
            rows.append((f"case_id_new_{subcase.get('case_type')}_{number}", subcase.get("case_type")))
    return rows


def _automatic_frame(app, module, form, link):
    """HQ's frame for an automatic ``link`` (no ``datums``) to a basic form: each target datum that asks for a
    selection, with the source datum id HQ fills it from, or None where nothing fills it and HQ writes the
    session's value of the target datum's own id (``workflow.py::_get_datums_matched_to_source``,
    ``_find_best_match``: the first source datum of the target's case type; a match drops every source datum of the
    target's id, ``WorkflowDatumMeta.to_stack_datum``). None where a side is not followed here."""
    targets = _selection_datum_rows(app, link)
    source = _source_datums(app, module, form)
    if targets is None or source is None:
        return None
    unused = list(source)
    frame = []
    for datum in targets:
        match = next((one for one in unused if one[1] and one[1] == datum["type"]), None)
        if match is not None:
            unused = [one for one in unused if one[0] != datum["id"]]
        frame.append((datum, None if match is None else match[0]))
    return frame, {one[0] for one in source}


def _save_to_case_create_types(app, form):
    """The case types of the form's Save to Case creates outside a repeat whose case id is drawn when the form opens
    (a ``setvalue`` on ``@case_id``, no bind calculating it): the creates Nova's automatic link would carry
    (``advancedEntryDatums.ts::candidateNewCases``) and HQ's build gives no session value. None where a create's type
    is not its block's label or its case id is calculated, which this check does not follow."""
    xform = app.xform(form)
    if xform is None:
        return None
    types = set()
    for node in xform.save_to_case:
        if not _creates(node):
            continue
        path = xform.paths.get(node)
        if path is None or xform.in_repeat(path):
            continue
        case_type = node.get(f"{{{VELLUM}}}case_type")
        if not case_type or any(bind.get("calculate") for bind in xform.binds.get(f"{path}/case/@case_id", ())):
            return None
        types.add(case_type)
    return types


def _created_types(app, module, form):
    """Every case type the form creates, wherever it creates it: its Save to Case creates, in a repeat or not, its
    ``open_case`` where it is active on a form that requires none, and its Case Management subcases. None where the
    form's XForm is not read here."""
    xform = app.xform(form)
    if xform is None:
        return None
    types = {node.get(f"{{{VELLUM}}}case_type") for node in xform.save_to_case if _creates(node)}
    actions = _actions(form)
    if _requires(form) == "none" and _active(actions.get("open_case")):
        types.add(module.get("case_type"))
    types.update(subcase.get("case_type") for subcase in _subcases(form))
    return types


def _unhanded_creates(app, module, form, link):
    """For an automatic link of an ordinary form in a basic menu whose list chooses one case: whether a target
    datum HQ fills from nothing is of a type the form creates in Save to Case, as ``"present"`` where the source's
    session holds the target datum's id and ``"absent"`` where not; ``"another-type"`` where datums are unfilled, of
    no type the form creates anywhere, and the source's session holds each one's id, a value of another case type
    (``forms-and-case-writes/automatic-form-link-reading-the-form-s-own-case-of-another-type``); ``"empty"`` where a
    datum is unfilled otherwise; False where every datum is filled; None where not followed here."""
    shaped = _automatic_frame(app, module, form, link)
    if shaped is None:
        return None
    frame, held = shaped
    unfilled = [datum for datum, source in frame if source is None]
    if not unfilled:
        return False
    creates = _save_to_case_create_types(app, form)
    if creates is None:
        return None
    for datum in unfilled:
        if datum["type"] in creates:
            return "present" if datum["id"] in held else "absent"
    created = _created_types(app, module, form)
    if created is None:
        return None
    if all(datum["id"] in held and datum["type"] not in created for datum in unfilled):
        return "another-type"
    return "empty"


def target_case_id_left_empty(use, manifest):
    """``forms-and-case-writes/form-links-datums-that-leave-the-target-s-case-id-empty``: a form link whose
    datums give none, or a blank one, for a datum its target's case selection needs; or an automatic link (no
    ``datums``) of an ordinary form that leaves a datum of its target unfilled (``_automatic_frame``), other than
    one a Save to Case create of the form would fill in Nova where the form's session holds the datum's id
    (``forms-and-case-writes/automatic-form-link-matching-a-created-case-hq-hands-on-to-nothing``), and other than
    datums of no type the form creates whose ids the form's session holds, which HQ fills with a case of another type
    (``forms-and-case-writes/automatic-form-link-reading-the-form-s-own-case-of-another-type``). A datum a
    several-case form's subcase fills is filled here, as HQ's matching fills it
    (``forms-and-case-writes/form-link-reading-a-several-case-form-s-subcase-no-case-is-created-under``). Those three
    HELD-NEW entries read the link's target as well as the link, which a HELD-NEW class may not
    (``test_a_held_new_reader_decides_by_the_uses_own_value``), so the lane leaves them to their witness rows."""
    at, form = _form(use)
    if form is None:
        return None
    module = at.app.module_of(form) or {}
    unsure = False
    for link in form.get("form_links") or []:
        link = link or {}
        if not link.get("form_id"):
            continue
        if not link.get("datums"):
            # An automatic link whose frame is not followed here (an advanced or child menu's, one into a menu
            # that is not basic) is left to the reader, as before automatic links were read here at all.
            if _unhanded_creates(at.app, module, form, link) in ("absent", "empty"):
                return True
            continue
        needed = _selection_datums(at.app, link)
        if needed is None:
            unsure = True
            continue
        given = {datum.get("name") for datum in link["datums"] if not _blank(at.app, (datum or {}).get("xpath"))}
        if needed - given:
            return True
    return None if unsure else False


def other_datum_names_or_module_target(use, manifest):
    """``forms-and-case-writes/form-links-datums-with-other-names-or-on-a-module-target``: a form link's datums
    on a module target, or naming a datum the link editor does not offer for its target form
    (``_selection_datums``)."""
    at, form = _form(use)
    if form is None:
        return None
    unsure = False
    for link in form.get("form_links") or []:
        link = link or {}
        if not link.get("datums"):
            continue
        if not link.get("form_id"):
            return True
        offered = _selection_datums(at.app, link)
        if offered is None:
            unsure = True
        elif {(datum or {}).get("name") for datum in link["datums"]} - offered:
            return True
    return None if unsure else False


def _child_matched(app, module, target):
    """Whether HQ's link editor offers a child menu as a link target from a form in ``module`` without
    ``FORM_LINK_ADVANCED_MODE`` (``views/forms.py::_get_linkable_forms_context``, ``is_child_match``): the form's
    menu has a parent, and that parent's case type is the target's parent's. None where either parent is not
    in the app."""
    if not module.get("root_module_id"):
        return False
    parent = app.modules_by_id.get(module.get("root_module_id"))
    target_parent = app.modules_by_id.get(target.get("root_module_id"))
    if parent is None or target_parent is None:
        return None
    return parent.get("case_type") == target_parent.get("case_type")


def other_module_target(use, manifest):
    """``forms-and-case-writes/form-links-target-any-other-module``: a form link to a module other than a
    top-level or child-matched module that does not show its forms in its parent: a display-only-forms
    (``put_in_root``) menu, or a child menu HQ's link editor does not match (``_child_matched``)."""
    at, form = _form(use)
    if form is None:
        return None
    module = at.app.module_of(form) or {}
    unsure = False
    for link in form.get("form_links") or []:
        target = (
            at.app.modules_by_id.get((link or {}).get("module_unique_id")) if not (link or {}).get("form_id") else None
        )
        if target is None:
            continue
        if target.get("put_in_root"):
            return True
        if target.get("root_module_id"):
            matched = _child_matched(at.app, module, target)
            if matched is None:
                unsure = True
            elif not matched:
                return True
    return None if unsure else False


def not_offered(use, manifest):
    """``forms-and-case-writes/any-other-post-form-workflow-outside-the-offered-set-previous``: a
    ``post_form_workflow`` the form settings do not offer: ``previous_screen`` in a multi-select module at
    the top level or under a multi-select root; ``module`` or ``parent_module`` under a multi-select root;
    ``previous_screen`` in an inline-search module on a form that does not require a case."""
    at, form = _form(use)
    if form is None:
        return None
    workflow = form.get("post_form_workflow")
    module = at.app.module_of(form) or {}
    root = at.app.root(module)
    multi = _multi_select(module)
    root_multi = root is not None and _multi_select(root)
    if workflow == "previous_screen":
        if multi and (root is None or root_multi):
            return True
        if _inline_search(module) and _requires(form) == "none":
            return True
    if workflow in ("module", "parent_module") and root_multi:
        return True
    return False


def _multi_select(module):
    return bool(((module.get("case_details") or {}).get("short") or {}).get("multi_select"))


def _offers_search(module):
    """``util.py::module_offers_search``: a search property or default filter."""
    config = module.get("search_config") or {}
    return bool(config.get("properties") or config.get("default_properties"))


def _inline_search(module):
    """``util.py::module_uses_inline_search``."""
    config = module.get("search_config") or {}
    return _offers_search(module) and bool(config.get("inline_search")) and bool(config.get("auto_launch"))


def _offered_workflows(app, module):
    """The post-submit destinations the form settings offer a menu's forms (``views/forms.py::get_form_view_
    context`` ``form_workflows``), beside the home screen, the first menu and a link."""
    offered = set()
    root = app.root(module)
    if root is None or not _multi_select(root):
        if not module.get("put_in_root"):
            offered.add("module")
        if not (_multi_select(module) or _inline_search(module)):
            offered.add("previous_screen")
    if root is not None and not root.get("put_in_root") and not _multi_select(root):
        offered.add("parent_module")
    return offered


def not_offered_under_conditional_link(use, manifest):
    """``forms-and-case-writes/post-form-workflow-fallback-module-parent-module-or-previous``: a fallback of
    ``module``, ``parent_module`` or ``previous_screen`` that the menu's form settings do not offer
    (``_offered_workflows``), under ``form`` with a conditional link."""
    at, form = _form(use)
    if form is None:
        return None
    fallback = form.get("post_form_workflow_fallback")
    if form.get("post_form_workflow") != "form" or fallback not in ("module", "parent_module", "previous_screen"):
        return False
    if not any((link or {}).get("xpath") for link in form.get("form_links") or []):
        return False
    return fallback not in _offered_workflows(at.app, at.app.module_of(form) or {})


# Case search -------------------------------------------------------------------------


def _search(use):
    at = _json(use)
    if at is None:
        return None, None
    return at, at.nearest("CaseSearch")


def _default_entries(at, config):
    entry = at.nearest("DefaultCaseSearchProperty")
    return (
        [entry]
        if entry is not None
        else [each for each in config.get("default_properties") or [] if isinstance(each, dict)]
    )


def _literal(app, text):
    """Whether Core reads an expression as one literal (None where the observation holds no reading of it)."""
    parsed = app.parsed(text)
    if parsed is None or "error" in parsed:
        return None
    return parsed["expressions"] in (["XPathStringLiteral"], ["XPathNumericLiteral"]) and not parsed["functions"]


# The tokens after which Core's lexer reads an operator (``Lexer.LEX_CONTEXT_OP``, ``proof/rules/_xpath.py``): a
# ``/`` after any other begins an absolute path.
_ENDS_A_VALUE = frozenset(
    {"WILDCARD", "NSWILDCARD", "QNAME", "VAR", "NUM", "STR", "RBRACK", "RPAREN", "DOT", "DBL_DOT"}
)


def _reads_an_absolute_path(text):
    """Whether an expression holds a path from the document's root (``/data/...``), read over Core's tokens: a ``/``
    or ``//`` where Core's lexer reads a value; None where the lexer does not read the text."""
    found = xpath_tokens(text or "")
    if found is None:
        return None
    previous = None
    for token in found:
        if token.kind in ("SLASH", "DBL_SLASH") and (previous is None or previous.kind not in _ENDS_A_VALUE):
            return True
        previous = token
    return False


def _reads_a_relative_path(text):
    """Whether an expression holds a path from the context node (a name, ``.``, ``..`` or ``@name`` where Core's
    lexer reads a value and no call follows); None where the lexer does not read the text."""
    found = xpath_tokens(text or "")
    if found is None:
        return None
    for index, token in enumerate(found):
        previous = found[index - 1] if index > 0 else None
        if previous is not None and (previous.kind in _ENDS_A_VALUE or previous.kind in ("SLASH", "DBL_SLASH")):
            continue
        following = found[index + 1] if index + 1 < len(found) else None
        if token.kind in ("DOT", "DBL_DOT", "AT", "WILDCARD", "NSWILDCARD"):
            return True
        if token.kind == "QNAME" and (following is None or following.kind != "LPAREN"):
            return True
    return False


def native_filter_unbound_value(use, manifest):
    """``case-search/native-filter-value-outside-screen-scope``: a default filter keyed by a native search key (any
    key but ``_xpath_query``) whose value reads what its search screen holds no value of. A path from the document's
    root (``/data/name``) names a form's answer, and the search screen is no form (Nova's ``search_filter_value``
    slot holds the session, lookups and the worker alone): in the class. A value of literals and calls that read no
    node, or that reads the session's context and its user alone, is outside it; any other read (a path from the
    context node, ``current()``, a session datum, another instance) is not told (None)."""
    at = _json(use)
    if at is None:
        return None
    entry = at.nearest("DefaultCaseSearchProperty")
    if entry is None:
        return None
    if entry.get("property") == "_xpath_query":
        return False
    value = entry.get("defaultValue")
    if not isinstance(value, str):
        return False
    absolute = _reads_an_absolute_path(value)
    if absolute is None:
        return None
    if absolute:
        return True
    parsed = at.app.parsed(value)
    if parsed is None or "error" in parsed:
        return None
    if "XPathPathExpr" not in parsed["expressions"]:
        return False
    if parsed["roots"] != ["instance"] or _reads_a_relative_path(value) is not False:
        return None
    screen = all(
        path["instance"] == "commcaresession"
        and path["steps"][:1] == ["session"]
        and path["steps"][1:2] in (["context"], ["user"])
        for path in parsed["instancePaths"]
    )
    return False if parsed["instancePaths"] and screen else None



def _server_order_keys(use):
    """The keys of a literal or dedicated server order at the source site of a use."""
    at, config = _search(use)
    if config is None:
        element = _suite_search_child(use, "data", "key")
        if element is None or element.get("key") != "commcare_sort":
            return None
        text = _literal_text(element.get("ref"))
        return [] if text is None else [part.lstrip("+-").split(":")[0] for part in text.split(",")]
    if not use.key.startswith(("schema:CaseSearch.custom_sort_properties", "schema:CaseSearchCustomSortProperty")):
        keys = []
        for entry in _default_entries(at, config):
            if entry.get("property") != "commcare_sort":
                continue
            text = _literal_text(entry.get("defaultValue"))
            if text is not None:
                keys.extend(part.lstrip("+-").split(":")[0] for part in text.split(","))
        return keys
    if not (config.get("properties") or config.get("default_properties")):
        return []
    row = at.nearest("CaseSearchCustomSortProperty")
    rows = [row] if row is not None else [each for each in config.get("custom_sort_properties") or [] if isinstance(each, dict)]
    return [row["property_name"] for row in rows if isinstance(row.get("property_name"), str)]


def default_order_unmapped_comparison(use, manifest):
    """Only a surviving unsortable comparison at the built-in receiver prevents results."""
    at, config = _search(use)
    if config is None:
        element = _suite_search_child(use, "data", "key")
        if element is None or element.get("key") != "commcare_sort":
            return False
        query = element.getparent()
        if any(child.get("key") in ("x_commcare_endpoint_id", "x_commcare_data_registry")
               or (_local(child) == "prompt" and child.get("key") == "commcare_sort" and child.get("exclude") != "true()")
               for child in query):
            return False
        sorts = [child for child in query if _local(child) == "data" and child.get("key") == "commcare_sort"]
        return sorts.index(element) in _unmapped_order_rows([_literal_text(child.get("ref")) for child in sorts])
    if config.get("case_search_endpoint_id") or config.get("data_registry"):
        return False
    routes = {"commcare_sort", "x_commcare_endpoint_id", "x_commcare_data_registry"}
    if any(row.get("name") in routes and not row.get("exclude") and not row.get("is_group")
           for row in config.get("properties") or [] if isinstance(row, dict)):
        return False
    entry = at.nearest("DefaultCaseSearchProperty")
    if entry is None or entry.get("property") != "commcare_sort":
        return False
    defaults = config.get("default_properties") or []
    if any(row.get("property") in routes - {"commcare_sort"} for row in defaults):
        return False
    sorts = [row for row in defaults if row.get("property") == "commcare_sort"]
    invalid = _unmapped_order_rows([_literal_text(row.get("defaultValue")) for row in sorts])
    return any(i in invalid and row is entry for i, row in enumerate(sorts))


def _unmapped_order_rows(values):
    invalid = set()
    for index, text in enumerate(values):
        if text is None:
            return set()
        for term in text.split(","):
            fields = term.split(":")
            comparison = fields[1] if len(fields) > 1 else "exact"
            if not comparison:
                invalid.clear()
            elif comparison not in ("exact", "numeric", "date"):
                invalid.add(index)
    return invalid


def server_order_reserved_property(use, manifest):
    """An order of a stored property Nova reserves, apart from the indexed record's own attribute keys."""
    keys = _server_order_keys(use)
    return None if keys is None else any(order_key_reserved(key) for key in keys)


def server_order_device_only_property(use, manifest):
    """An order of a case location kept outside Search's indexed case_json and metadata."""
    keys = _server_order_keys(use)
    if keys is None:
        return None
    return not any(order_key_reserved(key) for key in keys) and bool(SERVER_SEARCH_DEVICE_ONLY_KEYS.intersection(keys))


def request_config_key_runtime_value(use, manifest):
    """``case-search/a-commcare-sort-x-commcare-custom-related-case-property-or-case``: a ``commcare_sort``,
    ``x_commcare_custom_related_case_property`` or ``case_type`` default filter whose value Core does not
    read as one literal."""
    at, config = _search(use)
    if config is None:
        element = _suite_search_child(use, "data", "key") if use.key == "csql-key:commcare_sort" else None
        if element is None:
            return None
        ref = element.get("ref")
        return isinstance(ref, str) and xpath_tokens(ref) is not None and _literal_text(ref) is None
    unsure = False
    for entry in _default_entries(at, config):
        if entry.get("property") not in ("commcare_sort", "x_commcare_custom_related_case_property", "case_type"):
            continue
        literal = _literal(at.app, entry.get("defaultValue"))
        if literal is False:
            return True
        unsure = unsure or literal is None
    return None if unsure else False


def _one_literal_token(ref):
    """The one STR or NUM token an expression is, read with Core's lexer; None for any other expression."""
    found = xpath_tokens(ref) if isinstance(ref, str) else None
    return found[0] if found and len(found) == 1 and found[0].kind in ("STR", "NUM") else None


def _literal_order_no_order_row_spells(ref, refs):
    """A literal order the order rows leave to the device: a number, or a literal beside a calculated order, whose
    reset or comparison only the calculated value settles when the worker runs the Search
    (``search/index.ts::readDefaultFilters``)."""
    token = _one_literal_token(ref)
    if token is None:
        return False
    return token.kind == "NUM" or any(_one_literal_token(other) is None for other in refs)


def request_config_key_literal_value(use, manifest):
    """``case-search/default-properties-entry-keyed-commcare-sort-x-commcare-custom``: a literal ``commcare_sort``
    default filter that no order row spells, held as the value the device sends. Outside a project search or a
    registry (whose request Nova's reader does not read here). A literal related record property Nova's catalog
    cannot name is in the class too; its name rule is Nova's catalog, which this check does not read (None)."""
    at, config = _search(use)
    if config is None:
        element = _suite_search_child(use, "data", "key") if use.key == "csql-key:commcare_sort" else None
        if element is None or element.get("key") != "commcare_sort":
            return None
        query = element.getparent()
        if any(child.get("key") in ("x_commcare_endpoint_id", "x_commcare_data_registry") for child in query):
            return False
        refs = [child.get("ref") for child in query if _local(child) == "data" and child.get("key") == "commcare_sort"]
        return _literal_order_no_order_row_spells(element.get("ref"), refs)
    if config.get("case_search_endpoint_id") or config.get("data_registry"):
        return False
    defaults = [each for each in config.get("default_properties") or [] if isinstance(each, dict)]
    refs = [each.get("defaultValue") for each in defaults if each.get("property") == "commcare_sort"]
    unsure = False
    for entry in _default_entries(at, config):
        if entry.get("property") == "commcare_sort":
            if _literal_order_no_order_row_spells(entry.get("defaultValue"), refs):
                return True
        elif entry.get("property") == "x_commcare_custom_related_case_property":
            unsure = unsure or _one_literal_token(entry.get("defaultValue")) is not None
    return None if unsure else False


def related_case_property_twice(use, manifest):
    """``case-search/an-x-commcare-custom-related-case-property-entry-together-with``: an
    ``x_commcare_custom_related_case_property`` default filter beside ``custom_related_case_property``. A use
    inside a default filter is in the class only where that filter is the one keyed so (``_default_entries``), as
    Nova's reader refuses that filter alone (``search/index.ts::keyFinding``)."""
    at, config = _search(use)
    if config is None:
        return None
    keyed = any(
        each.get("property") == "x_commcare_custom_related_case_property" for each in _default_entries(at, config)
    )
    return keyed and bool(config.get("custom_related_case_property"))


def related_case_property_in_two_filters(use, manifest):
    """``case-search/x-commcare-custom-related-case-property-in-two-default-filters``: two or more default filters
    keyed ``x_commcare_custom_related_case_property`` on a search without ``custom_related_case_property`` (beside
    that setting the key is ``related_case_property_twice``'s). Core sends every default filter's value, a blank one
    too (``ValueQueryData.getValues``), so HQ receives the key twice whatever the values. A use inside a default
    filter is in the class only where that filter is one keyed so (``_default_entries``), as Nova's reader refuses
    each such filter (``search/index.ts::keyFinding``)."""
    at, config = _search(use)
    if config is None:
        return None
    if config.get("custom_related_case_property"):
        return False
    keyed = [
        each for each in config.get("default_properties") or []
        if isinstance(each, dict) and each.get("property") == "x_commcare_custom_related_case_property"
    ]
    return len(keyed) > 1 and any(
        each.get("property") == "x_commcare_custom_related_case_property" for each in _default_entries(at, config)
    )


def related_case_device_only_property(use, manifest):
    """HQ follows a case ID from case_json, which omits the case's location column."""
    at, config = _search(use)
    if config is None:
        return None
    if related_case_property_twice(use, manifest) or related_case_property_in_two_filters(use, manifest):
        return False
    if use.key == "schema:CaseSearch.custom_related_case_property":
        value = config.get("custom_related_case_property")
        return isinstance(value, str) and value in SERVER_SEARCH_DEVICE_ONLY_KEYS
    return any(
        row.get("property") == "x_commcare_custom_related_case_property"
        and _literal_text(row.get("defaultValue")) in SERVER_SEARCH_DEVICE_ONLY_KEYS
        for row in _default_entries(at, config)
    )


def data_registry_key(use, manifest):
    """``case-search/default-properties-entry-keyed-x-commcare-data-registry``."""
    at, config = _search(use)
    if config is None:
        return None
    return any(entry.get("property") == "x_commcare_data_registry" for entry in _default_entries(at, config))


def registry_named(use, manifest):
    """``case-search/data-registry-data-registry-workflow-additional-registry-cases``: a search whose
    ``data_registry`` holds text, with whatever ``data_registry_workflow`` and ``additional_registry_cases`` stand
    beside it. HQ reads the registry by truth (``util.py::module_offers_registry_search``), so a blank or absent
    registry names none, and the workflow and extra cases beside it are the INERT ``no-registry`` class."""
    at, config = _search(use)
    if config is None:
        return None
    return bool(config.get("data_registry"))



def project_search_endpoint_id(value):
    """A positive HQ AutoField id, where the search endpoint supplies the request."""
    return type(value) is int and 0 < value <= 2147483647


def _suite_search_child(use, tag, attribute):
    at = _xml(use, "runtime")
    if at is None or at.attribute != attribute or _local(at.element) != tag:
        return None
    query = at.element.getparent()
    session = query.getparent() if query is not None else None
    if session is None or _local(query) != "query" or _local(session) != "session":
        return None
    return at.element


def configured_search_endpoint(use, manifest):
    """HQ writes the bound service id as a literal in a Search query, not as an authored parameter."""
    if use.key != "csql-key:x_commcare_endpoint_id":
        return True
    element = _suite_search_child(use, "data", "key")
    if element is None:
        return False
    text = _literal_text(element.get("ref"))
    return bool(text and re.fullmatch(r"[1-9][0-9]{0,9}", text) and project_search_endpoint_id(int(text)))


def named_search_order(use, manifest):
    """The native order key on a supported literal request, in HQ's default row or a built query."""
    if use.key != "csql-key:commcare_sort":
        return True
    at, config = _search(use)
    if config is not None:
        if project_search_endpoint_id(config.get("case_search_endpoint_id")):
            return False
        row = at.nearest("DefaultCaseSearchProperty")
        ref = row.get("defaultValue") if row is not None else None
    else:
        element = _suite_search_child(use, "data", "key")
        ref = element.get("ref") if element is not None else None
    text = _literal_text(ref) if isinstance(ref, str) else None
    return _ordinary_sort_text(text)


def _ordinary_sort_text(text):
    if text is None:
        return False
    return all((len(parts) == 1 or parts[1] in ("exact", "date", "numeric"))
               for term in text.split(",") for parts in [term.lstrip("+-").split(":")])


def _orders_held_by_index_fallback(values):
    """Classify flattened terms in the order the native Search receiver reads them."""
    terms = []
    for row, value in enumerate(values):
        if value is None:
            return set()
        for part in value.split(","):
            fields = part.lstrip("+-").split(":")
            terms.append((row, fields[1] if len(fields) > 1 else "exact"))
    last_reset = max((index for index, (_, kind) in enumerate(terms) if not kind), default=-1)
    held = set()
    for index, (row, kind) in enumerate(terms):
        if kind in ("exact", "date", "numeric"):
            continue
        if index > last_reset:
            return set()
        held.add(row)
    return held


def default_filter_index_fallback(use, manifest):
    """The index reset and any literal order on a missing index field that it discards."""
    at, config = _search(use)
    if config is not None:
        row = at.nearest("DefaultCaseSearchProperty")
        if (
            row is None or row.get("property") != "commcare_sort"
            or config.get("case_search_endpoint_id") or config.get("data_registry")
            or any(isinstance(prompt, dict) and prompt.get("is_group") is not True and prompt.get("name") in
                   ("commcare_sort", "x_commcare_endpoint_id", "x_commcare_data_registry")
                   for prompt in config.get("properties") or [])
        ):
            return False
        defaults = config.get("default_properties")
        if not isinstance(defaults, list) or any(
            not isinstance(item, dict) or item.get("property") in ("x_commcare_endpoint_id", "x_commcare_data_registry")
            for item in defaults
        ):
            return False
        def stored_sort(item):
            value = item.get("defaultValue")
            return _literal_text(value) if isinstance(value, str) else None

        sorts = [item for item in defaults if item.get("property") == "commcare_sort"]
        held = _orders_held_by_index_fallback([stored_sort(item) for item in sorts])
        return any(i in held and item is row for i, item in enumerate(sorts))
    element = _suite_search_child(use, "data", "key")
    if element is None or element.get("key") != "commcare_sort":
        return False
    query = element.getparent()
    if any(child.get("key") in ("x_commcare_endpoint_id", "x_commcare_data_registry")
           or (_local(child) == "prompt" and child.get("key") == "commcare_sort") for child in query):
        return False
    sorts = [child for child in query if child.get("key") == "commcare_sort"]
    held = _orders_held_by_index_fallback([_literal_text(child.get("ref")) for child in sorts])
    return any(i in held and child == element for i, child in enumerate(sorts))


def endpoint_id_key(use, manifest):
    """``case-search/default-properties-entry-keyed-x-commcare-endpoint-id``."""
    at, config = _search(use)
    if config is None:
        return None
    return any(entry.get("property") == "x_commcare_endpoint_id" for entry in _default_entries(at, config))


def holds_no_default_value(entry):
    """Whether a default filter holds no value: its ``defaultValue`` is absent, no string, or blank once
    JavaScript's ``trim`` takes what ends it, as Nova's reader reads it (``search/index.ts``, the row it refuses
    whole). HQ keeps no ``None`` there (``DefaultCaseSearchProperty.defaultValue``, ``exclude_if_none``)."""
    value = entry.get("defaultValue")
    return not isinstance(value, str) or not value.strip("".join(JS_WHITESPACE))


def missing_default_value(use, manifest):
    """``case-search/default-properties-entry-with-no-defaultvalue-…``: a default filter with no
    ``defaultValue`` (HQ stores an empty one as none, ``DefaultCaseSearchProperty.wrap``). The class stands at
    the filter itself (``schema:DefaultCaseSearchProperty``, which the extraction makes a use of only for such a
    filter), where Nova's reader refuses the whole filter: the list that holds it, and its keys, are in no such
    class."""
    at = _json(use)
    if at is None:
        return None
    if at.key is not None or at.scope[-1][0] != "DefaultCaseSearchProperty":
        return False
    return holds_no_default_value(at.owner)


def blacklisted_owner_ids_twice(use, manifest):
    """``case-search/that-entry-together-with-blacklisted-owner-ids-expression``: a
    ``commcare_blacklisted_owner_ids`` default filter beside ``blacklisted_owner_ids_expression``. A use inside a
    default filter is in the class only where that filter is the one keyed so (``_default_entries``), as Nova's
    reader refuses that filter alone (``search/index.ts::keyFinding``)."""
    at, config = _search(use)
    if config is None:
        return None
    keyed = any(each.get("property") == "commcare_blacklisted_owner_ids" for each in _default_entries(at, config))
    return keyed and bool(config.get("blacklisted_owner_ids_expression"))


def shared_by_filter_and_prompt(use, manifest):
    """``case-search/a-default-filter-and-a-search-property-sharing-one-name``: a prompt's ``name`` a default
    filter's ``property`` also names, and that filter's ``property``; a use in a prompt or a filter that shares
    no name is in no such class (``search/prompts.ts``, ``nameShared``)."""
    at, config = _search(use)
    if config is None:
        return None
    prompts = {each.get("name") for each in config.get("properties") or [] if isinstance(each, dict)} - {None, ""}
    filters = {each.get("property") for each in config.get("default_properties") or [] if isinstance(each, dict)}
    filters -= {None, ""}
    prompt = at.nearest("CaseSearchProperty")
    if prompt is not None:
        return prompt.get("name") in filters
    entry = at.nearest("DefaultCaseSearchProperty")
    if entry is not None:
        return entry.get("property") in prompts
    return bool(prompts & filters)


def _required(prompt):
    return bool(((prompt.get("required") or {}).get("test")) if isinstance(prompt.get("required"), dict) else False)


def _validations(prompt):
    return [each for each in prompt.get("validations") or [] if isinstance(each, dict)]


def name_check_allows_both_quote_delimiters(use, manifest):
    """A retained Name check lets the legacy request send text it cannot quote."""
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    prompt = at.nearest("CaseSearchProperty") if config is not None else None
    if at is None or at.key != "test" or prompt is None or not prompt.get("exclude"):
        return False
    validations = _validations(prompt)
    if len(validations) != 1 or validations[0] is not at.owner or _address_receiver_widget(prompt) != "text":
        return False
    name = prompt.get("name")
    prompts = [one for one in config.get("properties") or [] if isinstance(one, dict)]
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name):
        return False

    fields = "instance('search-input:results')/input/field"

    def answer(key):
        return f"{fields}[@name = '{key}']"

    source = tree(at.value) if isinstance(at.value, str) else None
    match source:
        case ("call", "regex", (tested, ("str", pattern))) if pattern in ("^.+$", "^[a-z].*$", "^[A-Z].*$", "^[a-z]+$"):
            pass
        case _:
            return False
    allowed_reads = {
        tree(spelling)
        for row in prompts
        if isinstance(key := row.get("name"), str)
        and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key)
        and (key != name or pattern != "^[a-z]+$")
        for spelling in (answer(key), f"if(count({fields}) > 0, {answer(key)}, '')")
    }
    if tested not in allowed_reads:
        return False
    # A single- or double-delimited concat has no third branch for an answer
    # containing both delimiters. HQ’s legacy Name row uses the case-name index.
    name_read = answer(name)
    guarded_names = {
        tree(f"""if(count({name_read}), concat("case_name = '", {name_read}, "'"), 'match-all()')"""),
        tree(f"""if(count({name_read}), concat('case_name = "', {name_read}, '"'), 'match-all()')"""),
    }
    return any(
        row.get("property") == "_xpath_query"
        and isinstance(value := row.get("defaultValue"), str)
        and tree(value) in guarded_names
        for row in _default_entries(at, config)
    )


def _prompt_reader(test):
    def reader(use, manifest):
        at = _json(use)
        if at is None:
            return None
        prompt = at.nearest("CaseSearchProperty")
        if prompt is None:
            return None
        return test(prompt)

    return reader


def additional_record_type_without_menu(use, manifest):
    """A menu settings save sends only the currently offered selected types."""
    at = _json(use)
    if at is None:
        return None
    app = at.nearest("Application", "LinkedApplication")
    menu = at.nearest(*MODULES)
    requested = at.value
    if app is None or menu is None or not isinstance(requested, list):
        return None
    kind = menu.get("doc_type")
    if kind == "ShadowModule" or (kind != "AdvancedModule" and menu.get("case_type") == ""):
        return False
    if any(not isinstance(name, str) or re.fullmatch(r"[A-Za-z0-9_-]+", name) is None for name in requested):
        return None
    available = {
        row["case_type"] for row in app.get("modules") or []
        if isinstance(row, dict) and isinstance(row.get("case_type"), str) and row["case_type"]
    }
    # Core never treats the menu's own type as an additional selection.
    # Nova's first publish omits that redundant checkbox. The following HQ
    # save sees only the genuinely additional types.
    additional = [name for name in requested if name != menu.get("case_type")]
    return any(name in available for name in additional) and any(name not in available for name in additional)


def _search_grouping_outside_grammar(use):
    """The Search prompt at ``use`` when its heading name or key, or its field key, is outside Nova's grammar."""
    at = _json(use)
    if at is None:
        return None
    search = at.nearest("CaseSearch")
    prompt = at.nearest("CaseSearchProperty")
    if search is None or prompt is None:
        return None
    key = prompt.get("group_key")
    if prompt.get("is_group") is True:
        name = prompt.get("name")
        outside = not (
            isinstance(name, str) and _search_label_key(name)
            and isinstance(key, str) and _search_group_membership_key(key)
        )
    else:
        # A field's own key alone: the reader refuses its ``group_key`` and reads the rest of the field.
        outside = (
            use.key == "schema:CaseSearchProperty.group_key"
            and bool(key) and not (isinstance(key, str) and _search_group_membership_key(key))
        )
    return prompt if outside else False


# What lxml refuses in the suite HQ's build writes a key into: a character XML 1.0 cannot carry.
_XML_UNWRITABLE = re.compile("[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]")


def _hq_reads_back_search_heading_name(name):
    """HQ's build reads back the wording and hint lines it writes under a heading's name
    (``commcare_translations.py::dumps`` then ``loads``, whose ``line.index('=')`` stops it)."""
    for key in (f"search_property.m0.{name}", f"search_property.m0.{name}.hint"):
        for piece in f"{key.strip()}=text".split("\n"):
            kept = re.split(r"(?<!\\)#", piece)[0].strip()
            if kept and "=" not in kept:
                return False
    return True


def _hq_builds_and_keeps_search_grouping(prompt):
    """HQ builds the prompt's grouping and its Case Search editor keeps it (``prompts.ts::hqBuildsAndKeepsSearchHeading``)."""
    key = prompt.get("group_key")
    if prompt.get("is_group") is not True:
        return isinstance(key, str) and not _XML_UNWRITABLE.search(key)
    name = prompt.get("name")
    return (
        isinstance(key, str) and key != "" and not _XML_UNWRITABLE.search(key)
        and isinstance(name, str) and name != "" and _hq_reads_back_search_heading_name(name)
    )


def search_group_layout_unreadable(use, manifest):
    """A heading or field grouping HQ cannot build, or a heading its Case Search editor deletes."""
    prompt = _search_grouping_outside_grammar(use)
    if prompt is None or prompt is False:
        return prompt
    return not _hq_builds_and_keeps_search_grouping(prompt)


def search_heading_name_or_key_outside_grammar(use, manifest):
    """A heading name or key, or a field key, HQ builds and keeps that Nova's grammar leaves out."""
    prompt = _search_grouping_outside_grammar(use)
    if prompt is None or prompt is False:
        return prompt
    return _hq_builds_and_keeps_search_grouping(prompt)


def nonempty_unmatched_search_heading(use, manifest):
    element = _suite_search_child(use, "prompt", "group_key")
    if element is not None:
        key = element.get("group_key")
        headings = [heading.get("key") for heading in _children(element.getparent())
                    if _local(heading) == "group"]
        return _search_group_membership_key(key) and bool(headings) and key not in headings
    at = _json(use)
    if at is None:
        return None
    search = at.nearest("CaseSearch")
    prompt = at.nearest("CaseSearchProperty")
    if search is None or prompt is None or prompt.get("is_group") is True:
        return False
    key = prompt.get("group_key")
    if not isinstance(key, str) or not _search_group_membership_key(key):
        return False
    headings = [
        row.get("group_key") for row in search.get("properties") or []
        if isinstance(row, dict) and row.get("is_group") is True
    ]
    return bool(headings) and key not in headings


def search_group_heading_unreadable(use, manifest):
    """An otherwise valid header needs a readable localized label map."""
    at = _json(use)
    if at is None:
        return None
    prompt = at.nearest("CaseSearchProperty")
    if prompt is None or prompt.get("is_group") is not True:
        return False
    outside = _search_grouping_outside_grammar(use)
    if outside is not None and outside is not False:
        return False
    labels = prompt.get("label")
    if not isinstance(labels, dict):
        return True
    app = at.nearest("Application", "LinkedApplication") or {}
    languages = app.get("langs") or ["en"]
    # HQ picks each requested language before the first build language with
    # a stored value. With neither, _trans takes the first stored language.
    fallback = next(
        (labels[code] for code in languages if labels.get(code) is not None),
        labels[min(labels)] if labels else "",
    )
    chosen = [fallback if labels.get(code) is None else labels[code] for code in languages]
    return any(word is not None and not isinstance(word, (str, bool)) for word in chosen)


# The input types HQ's Case List page shows over an address appearance (``case_claim.js::_getAppearance`` tests them
# last), which HQ's build also writes over the ``input="address"`` the appearance gives
# (``remote_requests.py::build_query_prompts``): beside one, the prompt is no address field.
INPUTS_OVER_ADDRESS = frozenset({"date", "daterange", "checkbox"})


def _address_field(prompt):
    return prompt.get("appearance") == "address" and prompt.get("input_") not in INPUTS_OVER_ADDRESS



def _canonical_address_default(raw):
    from unicodedata import category

    from proof.checks.xpath_tree import tree

    parsed = tree(raw) if isinstance(raw, str) else None
    if not parsed:
        return False
    if parsed[0] == "str":
        pieces = (parsed,)
    elif parsed[:2] == ("call", "concat") and len(parsed[2]) == 2:
        prefix, value = parsed[2]
        for field in ("username", "userid", "deviceid", "appversion", "drift"):
            worker_value = f"instance('commcaresession')/session/context/{field}"
            if prefix[0] == "str" and value == tree(worker_value):
                return _canonical_address_default(f"'{prefix[1]}'") and raw == f"concat('{prefix[1]}', {worker_value})"
        pieces = parsed[2]
    else:
        return False
    if not all(
        node[0] == "str" and node[1].strip()
        and not any(
            char in ("'", "\ufeff", "\ufffe", "\uffff") or category(char) in ("Cc", "Cs")
            for char in node[1]
        ) for node in pieces
    ):
        return False
    literals = [f"'{node[1]}'" for node in pieces]
    expected = literals[0] if len(literals) == 1 else f"concat({', '.join(literals)})"
    return raw == expected


def worker_name_order_in_text_default(use, manifest):
    """The ordinary prompt has the native worker session while evaluating its starting text."""
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    prompt = at.nearest("CaseSearchProperty") if config is not None else None
    if (
        prompt is None or prompt.get("input_") not in (None, "text")
        or any(prompt.get(key) for key in ("hidden", "exclude", "is_group", "appearance"))
    ):
        return False
    raw = prompt.get("default_value")
    if not isinstance(raw, str):
        return False
    return _orders_worker_identity(tree(raw), pair=True)


def _orders_worker_identity(node, *, pair=False, include_app_version=False):
    from proof.checks.xpath_tree import tree

    worker_paths = (
        tree("instance('commcaresession')/session/context/username"),
        tree("instance('commcaresession')/session/context/userid"),
        tree("instance('commcaresession')/session/context/deviceid"),
    )
    paired_paths = (
        (*worker_paths, tree("instance('commcaresession')/session/context/appversion"))
        if include_app_version else worker_paths
    )

    def contains_order(node):
        if not isinstance(node, tuple):
            return False
        if (pair and len(node) == 3 and node[0] in ("LT", "GT", "LTE", "GTE", "LE", "GE")
                and node[1] in paired_paths and node[2] in paired_paths):
            return True
        if len(node) == 3 and (
            (node[0] == "GT" and node[1] in worker_paths)
            or (node[0] == "LT" and node[1] == worker_paths[2])
        ):
            literal = node[2]
            if isinstance(literal, tuple) and len(literal) == 2 and literal[0] == "str":
                value = literal[1]
                if (
                    value.strip()
                    and not re.fullmatch(
                        r"\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?",
                        value, re.ASCII,
                    )
                    and ISO_DATETIME_LITERAL.fullmatch(value) is None
                ):
                    return True
        return any(contains_order(child) for child in node)

    return contains_order(node)



def worker_name_order_in_shared_owner_exclusion(use, manifest):
    """A Search and its case list use the same typed owner expression."""
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    if config is None:
        return False
    module = at.nearest(*MODULES)
    raw = config.get("blacklisted_owner_ids_expression")
    if module is None or not isinstance(raw, str):
        return False
    case_details = module.get("case_details")
    short = case_details.get("short") if isinstance(case_details, dict) else None
    restriction = short.get("filter") if isinstance(short, dict) else None
    if not isinstance(restriction, str) or not _orders_worker_identity(tree(raw), pair=True, include_app_version=True):
        return False
    clause = tree(f"{raw} = '' or not(selected({raw}, @owner_id))")
    filters = tree(restriction)
    return clause is not None and (
        clause == filters or (
            filters is not None and filters[0] == "AND" and filters[1][-1] == clause
        )
    )



def case_search_case_itemset_without_editor_source(use, manifest):
    """The Case List editor calls includes() on this omitted source."""
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    if at is None or config is None or at.key != "nodeset":
        return None
    prompt = at.nearest("CaseSearchProperty")
    itemset = at.nearest("Itemset")
    if (
        prompt is None or prompt.get("input_") not in ("select", "select1")
        or not isinstance(itemset, dict) or "instance_id" in itemset
        or not isinstance(at.value, str)
    ):
        return False
    match tree(at.value):
        case ("path", "SLASH", instance, (
            ("step", "child", "casedb", ()), ("step", "child", "case", _),
        )):
            return instance == tree("instance('casedb')")
    return False


def case_search_choice_without_editor_binding(use, manifest):
    """HQ's _get_itemset requires five values for each choice widget.

    Recover an omitted table only from the fixture at the root of the
    rows path. In particular, a fixture read in a predicate cannot
    identify the table to show in the Case List editor.
    """
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    if config is None or at.key != "nodeset":
        return None
    prompt = at.nearest("CaseSearchProperty")
    itemset = at.nearest("Itemset")
    if (
        prompt is None or prompt.get("input_") not in ("select1", "select", "checkbox")
        or not isinstance(itemset, dict)
        or case_search_case_itemset_without_editor_source(use, manifest)
    ):
        return False
    editor = itemset.get("instance_id")
    if editor and (not isinstance(editor, str) or editor.split(":", 1)[0] != "item-list"):
        return False
    if any(not itemset.get(key) for key in ("nodeset", "label", "value", "sort")):
        return True
    if editor and editor.removeprefix("item-list:") and editor != "item-list":
        return False
    path = tree(at.value) if isinstance(at.value, str) else None
    while path:
        match path:
            case ("path", "SLASH", ("call", "instance", (("str", source),)), (
                ("step", "child", root, _), *_,
            )) if source.startswith("item-list:"):
                tag = source.removeprefix("item-list:")
                return not (tag and root == f"{tag}_list")
            case ("filter", base, _) | ("path", _, base, _):
                path = base
            case _:
                break
    return True


def case_search_choice_binding_climbs_to_a_parent(use, manifest):
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    if config is None or at.key not in {"nodeset", "label", "value", "sort"}:
        return None

    def climbs(node):
        match node:
            case ("path", _, base, steps):
                return climbs(base) or any(axis == "parent" for _, axis, _, _ in steps)
            case ("filter", base, _):
                return climbs(base)
            case ("call", "jr:itext", (argument,)):
                return climbs(argument)
        return False

    return climbs(tree(at.value)) if isinstance(at.value, str) else False


def case_search_choice_translation_key_closes_early(use, manifest):
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    if config is None or at.key != "label":
        return None
    source = at.value
    match tree(source) if isinstance(source, str) else None:
        case ("call", "jr:itext", (_,)):
            # QueryPromptParser takes everything before the first closing
            # parenthesis, including when that character occurs in a string.
            return source.count(")") > 1
    return False


def case_search_choice_projection_fixture_is_not_loaded(use, manifest):
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    if config is None or at.key not in {"label", "value", "sort"}:
        return None

    def fixtures(node):
        # A predicate runs only for the rows already selected. Without
        # their data, its evaluation cannot establish a definite refusal.
        match node:
            case ("call", "instance", (("str", name),)) if name in {"groups", "locations"}:
                return {name}
            case ("path", _, base, _) | ("filter", base, _):
                return fixtures(base)
            case ("call", "if", (condition, yes, no)):
                required = fixtures(condition)
                match condition:
                    case ("call", "true", ()):
                        return required | fixtures(yes)
                    case ("call", "false", ()):
                        return required | fixtures(no)
                return required | (fixtures(yes) & fixtures(no))
            case ("call", _, arguments):
                return set().union(*(fixtures(argument) for argument in arguments))
            case ("AND" | "OR", (first, *_)):
                return fixtures(first)
            case (_, left, right):
                return fixtures(left) | fixtures(right)
        return set()

    used = fixtures(tree(at.value)) if isinstance(at.value, str) else set()
    if not used:
        return False
    prompt = at.nearest("CaseSearchProperty")
    module = at.nearest(*MODULES)
    position = next((i for i, value in enumerate(at.app.modules) if value is module), None)
    if position is None or prompt is None:
        return None
    scope = f"m{position}"
    command_ids = {f"search_command.{scope}", scope}
    found = []
    for suite in _app_suites(at.app):
        for entry in _children(suite.root):
            command = _command_id(entry) or ""
            if command not in command_ids and not command.startswith(f"{scope}-f"):
                continue
            if not any(
                element.get("key") == prompt.get("name")
                for element in entry.iter("prompt")
            ):
                continue
            available = {element.get("id") for element in entry.findall("instance") if element.get("src")}
            found.append(bool(used - available))
    return found[0] if found and all(held == found[0] for held in found) else None


def case_search_choice_nodes_from_a_missing_lookup_column(use, manifest):
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    if config is None or at.key != "nodeset":
        return None
    source = tree(at.value) if isinstance(at.value, str) else None
    while source is not None and source[0] == "filter":
        source = source[1]
    match source:
        case ("path", "SLASH", ("call", "instance", (("str", instance),)), (
            ("step", "child", root, ()), ("step", "child", table, _),
            ("step", "child", column, _),
        )) if (instance == f"item-list:{table}" and root == f"{table}_list"
                and table != "*" and column != "*"):
            verdicts = [table in fields and column not in fields[table] for fields in at.app.lookup_fields]
            return verdicts[0] if verdicts and all(value == verdicts[0] for value in verdicts) else None
    return False


def case_search_lookup_root_is_wildcard(use, manifest):
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    if at is None or config is None or at.key != "nodeset":
        return None
    match tree(at.value) if isinstance(at.value, str) else None:
        case ("path", "SLASH", ("call", "instance", (("str", source),)), (
            ("step", "child", "*", _), *_,
        )):
            return source.startswith("item-list:")
    return False


def case_search_later_restored_position(use, manifest):
    """A simple CSQL Text comparison reads one position among restored cases."""
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    entry = at.nearest("DefaultCaseSearchProperty") if config is not None else None
    if entry is None or entry.get("property") != "_xpath_query" or at.key != "defaultValue":
        return None
    raw = entry.get("defaultValue")
    if not isinstance(raw, str):
        return False
    match tree(raw):
        case ("call", "concat", (("str", prefix), ("path", "SLASH", instance, (
            ("step", "child", "casedb", ()),
            ("step", "child", "case", (*filters, ("num", position))),
            ("step", "child", prop, ()),
        )), ("str", delimiter))):
            match filters:
                case []:
                    pass
                case [("EQ", type_attr, ("str", case_type))] if type_attr == tree("@case_type") and case_type:
                    pass
                case _:
                    return False
            return (
                instance == tree("instance('casedb')")
                and position.is_integer() and 2 <= position <= 2_147_483_647
                and delimiter in ('"', "'") and prefix == f"{prop} = {delimiter}"
            )
    return False


def case_search_closed_case_names(use, manifest):
    """The editor's lookup source is separate from this closed-case itemset."""
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    if at is None or config is None:
        return None
    module = at.nearest("Module")
    prompt = at.nearest("CaseSearchProperty")
    case_type = (module or {}).get("case_type")
    if (
        not isinstance(case_type, str) or not case_type
        or config.get("data_registry") or config.get("case_search_endpoint_id")
        or prompt is None or prompt.get("input_") != "select1" or prompt.get("receiver_expression")
    ):
        return False
    itemset = prompt.get("itemset")
    if not isinstance(itemset, dict):
        return False
    editor_source = itemset.get("instance_id")
    nodeset = itemset.get("nodeset")
    if (
        not isinstance(editor_source, str) or not editor_source.startswith("item-list:")
        or editor_source == "item-list:" or not isinstance(nodeset, str)
        or any(itemset.get(key) != "case_name" for key in ("label", "value", "sort"))
    ):
        return False
    match tree(nodeset):
        case ("path", "SLASH", instance, (
            ("step", "child", "casedb", ()), ("step", "child", "case", (("EQ", type_attr, ("str", value)), closed)),
        )):
            return (
                instance == tree("instance('casedb')") and type_attr == tree("@case_type")
                and value == case_type and closed == tree("@status = 'closed'")
            )
    return False


def required_condition_counts_restored_cases(use, manifest):
    """A Search requirement counts all restored cases or narrows the count by type."""
    from proof.checks.xpath_tree import tree

    at, config = _search(use)
    prompt = at.nearest("CaseSearchProperty") if config is not None else None
    if (
        prompt is None or _address_field(prompt) or prompt.get("hidden") or prompt.get("is_group")
        or not _required(prompt)
    ):
        return False
    raw = prompt["required"]["test"]
    if not isinstance(raw, str):
        return False
    case_instance = tree("instance('casedb')")
    case_type_attribute = tree("@case_type")
    expression = tree(raw)

    def contains_count(node):
        if not isinstance(node, tuple):
            return False
        match node:
            case ("call", "count", (("path", "SLASH", instance, (
                ("step", "child", "casedb", ()), ("step", "child", "case", ()),
            )),)):
                return instance == case_instance
            case ("call", "count", (("path", "SLASH", instance, (
                ("step", "child", "casedb", ()),
                ("step", "child", "case", (("EQ", field, ("str", found_type)), *filters)),
            )),)):
                if instance == case_instance and field == case_type_attribute and found_type:
                    if not filters:
                        return True
                    match filters:
                        case [("EQ", ("path", None, None, (("step", "child", first, ()),)), other)]:
                            match other:
                                case ("str", _):
                                    return bool(first)
                                case ("path", None, None, (("step", "child", second, ()),)):
                                    return bool(first and second)
                                case ("path", None, None, (
                                    ("step", "child", "index", ()), ("step", "child", identifier, ()),
                                )):
                                    return (
                                        _authored_property_name(first) and _index_is_xml_name(identifier)
                                        and all(_worker_name_acceptance(identifier))
                                        and re.search(r"(?<!\d)\.(?!\d)", identifier) is None
                                    )
                                case ("path", None, None, (
                                    ("step", "child", parent, ()), ("step", "child", child, ()),
                                )):
                                    # Core reads a child of a flat case property as empty text.
                                    # Keep the two containers and other count operators out of this class.
                                    return (
                                        expression == ("GT", node, ("num", 0))
                                        and parent not in {"index", "attachments"}
                                        and all(_authored_property_name(name) for name in (first, parent, child))
                                    )
        return any(contains_count(child) for child in node)

    return contains_count(expression)


ADDRESS_PICKER_SELECTOR = re.compile(
    "(?:--|-[A-Za-z_\u0080-\U0010ffff]|[A-Za-z_\u0080-\U0010ffff])[A-Za-z0-9_\u0080-\U0010ffff-]*"
)


def address_picker_name_begins_with_a_digit(use, manifest):
    """The unescaped CSS ID cannot mount the Web Apps address widget."""
    at = _json(use)
    prompt = at.nearest("CaseSearchProperty") if at is not None else None
    if prompt is None or at.key != "appearance" or at.value != "address":
        return False
    name = prompt.get("name")
    return (isinstance(name, str) and bool(re.match(r"[0-9]", name))
            and not prompt.get("is_group")
            and prompt.get("input_") in (None, "", "address")
            and not (prompt.get("required") or {}).get("test")
            and not prompt.get("validations"))


def address_picker_name_web_apps_cannot_select(use, manifest):
    """Web Apps finds the address picker's place by ``#<name>_mapbox``, unescaped
    (``query.js::initMapboxWidget``, ``utils.js::renderMapboxInput``), which names that place only where
    ``<name>_mapbox`` is a plain CSS identifier (``lib/domain/modules.ts::isSearchAddressPickerSelectable``); a
    leading digit is ``address_picker_name_begins_with_a_digit``'s."""
    at = _json(use)
    prompt = at.nearest("CaseSearchProperty") if at is not None else None
    if prompt is None or at.key != "appearance" or at.value != "address":
        return False
    name = prompt.get("name")
    return (isinstance(name, str) and not re.match(r"[0-9]", name)
            and not ADDRESS_PICKER_SELECTOR.fullmatch(f"{name}_mapbox")
            and not prompt.get("is_group")
            and prompt.get("input_") in (None, "", "address")
            and not (prompt.get("required") or {}).get("test")
            and not prompt.get("validations"))


def legacy_address_input_without_appearance(use, manifest):
    """Legacy input that cannot use the ordinary Geocoder Broadcast normalization."""
    at = _json(use)
    prompt = at.nearest("CaseSearchProperty") if at is not None else None
    return (
        at is not None and at.key == "input_" and prompt is not None
        and not prompt.get("is_group") and prompt.get("input_") == "address"
        and prompt.get("appearance") != "address" and not _ordinary_address_source(prompt)
    )


def redundant_address_input(use, manifest):
    at = _json(use)
    prompt = at.nearest("CaseSearchProperty") if at is not None else None
    return (at is not None and at.key == "input_" and _ordinary_address_source(prompt)
            and prompt.get("appearance") == "address" and prompt.get("input_") == "address")


def legacy_address_input_kept_as_appearance(use, manifest):
    at = _json(use)
    prompt = at.nearest("CaseSearchProperty") if at is not None else None
    return (at is not None and at.key == "input_" and _ordinary_address_source(prompt)
            and prompt.get("appearance") in (None, "") and prompt.get("input_") == "address")


def ordinary_address_search_marker(use, manifest):
    """The editor's address widget, independently of its registered default expression and subscriptions."""
    if use.key == "prompt-input:address":
        element = _suite_search_child(use, "prompt", "input")
        return element is not None and element.get("input") == "address" and not any(element.get(key) for key in (
            "appearance", "receive",
        ))
    if use.key != "prompt-appearance:address":
        return True
    at, config = _search(use)
    return config is not None and _ordinary_address_source(at.nearest("CaseSearchProperty"))


def _ordinary_address_source(prompt):
    name = prompt.get("name") if prompt is not None else None
    if not isinstance(name, str) or re.fullmatch(
        r"(?:--|-[A-Za-z_-􏿿]|[A-Za-z_-􏿿])[A-Za-z0-9_-􏿿-]*",
        name + "_mapbox",
    ) is None:
        return False
    if not name:
        return False
    itemset = prompt.get("itemset")
    appearance, input_type = prompt.get("appearance"), prompt.get("input_")
    return ((appearance == "address" and input_type in (None, "", "address")
             or appearance in (None, "") and input_type == "address")
            and not any(prompt.get(key) for key in ("is_group", "receiver_expression"))
            and not _required(prompt) and not _validations(prompt)
            and not (isinstance(itemset, dict) and itemset.get("nodeset")))


def address_with_retained_default(use, manifest):
    """The address starting spellings stored in older Nova documents; other defaults use expression claims."""
    at, config = _search(use)
    prompt = at.nearest("CaseSearchProperty") if config is not None else None
    return _ordinary_address_source(prompt) and _canonical_address_default(prompt.get("default_value"))


address_with_required_or_validations = _prompt_reader(
    lambda prompt: _address_field(prompt) and (_required(prompt) or bool(_validations(prompt)))
)
address_with_required_or_validations.__doc__ = """``case-search/appearance-address-with-required-or-validations``: an
address field (an address appearance with no ``input_`` HQ's build and Case List page put over it) with a requirement
or a validation."""

hidden_with_required_or_validations = _prompt_reader(
    lambda prompt: bool(prompt.get("hidden")) and (_required(prompt) or bool(_validations(prompt)))
)
hidden_with_required_or_validations.__doc__ = """``case-search/hidden-together-with-required-or-validations``."""

allow_blank_on_a_hidden_prompt = _prompt_reader(
    lambda prompt: bool(prompt.get("hidden")) and bool(prompt.get("allow_blank_value"))
)
allow_blank_on_a_hidden_prompt.__doc__ = """``case-search/allow-blank-value-on-a-hidden-prompt``: ``allow_blank_value`` on a
``hidden`` prompt, whose row Web Apps hides whole (``query.js``, ``d-none``) and whose checkbox starts unchecked
(``query.js::initialize``)."""

def allow_blank_beside_the_owner(use, manifest):
    """``case-search/allow-blank-value-on-a-prompt-named-owner-id``: ``allow_blank_value`` on an ``owner_id``
    prompt without ``exclude`` that sends its blank, which reaches HQ as the owner filter, and HQ refuses a second
    value beside an owner (``case_search/models.py::SearchCriteria._validate_multiple_terms``). A shown prompt has
    its own box. A hidden one sends the blank only where a shown address picker's own box ticks it (Web Apps ticks
    each prompt whose receive topic is the picker's name, ``query.js::toggleBlankSearch``) and the prompt draws
    again, which only a prompt with choices does (``notifyFieldChange`` redraws each field whose answer carries
    ``itemsetChoices``); ``getEncodedValue`` sends what the drawn box shows."""
    at, config = _search(use)
    prompt = at.nearest("CaseSearchProperty") if at is not None else None
    if prompt is None:
        return None
    if prompt.get("exclude") or prompt.get("name") != "owner_id" or not prompt.get("allow_blank_value"):
        return False
    if not prompt.get("hidden"):
        return True
    itemset, receive = prompt.get("itemset"), prompt.get("receiver_expression")
    if config is None or not (isinstance(itemset, dict) and itemset.get("nodeset")) or not isinstance(receive, str):
        return False
    topic = receive.split("-", 1)[0]
    return any(
        isinstance(row, dict) and row.get("name") == topic and _ordinary_address_source(row)
        and row.get("allow_blank_value") is True and row.get("hidden") is not True
        for row in config.get("properties") or []
    )

later_validations = _prompt_reader(
    lambda prompt: len(_validations(prompt)) > 1 and not prompt.get("hidden") and not _address_field(prompt)
)
later_validations.__doc__ = """``case-search/validations-1``: ``validations[1:]`` on a prompt neither hidden nor an
address (the editor edits only ``[0]``)."""


def _itemset_scheme(prompt):
    instance = ((prompt.get("itemset") or {}).get("instance_id")) if isinstance(prompt.get("itemset"), dict) else None
    return instance.split(":", 1)[0] if instance else None


mobile_ucr_reports = _prompt_reader(
    lambda prompt: prompt.get("input_") in ("select1", "select") and _itemset_scheme(prompt) == "commcare-reports"
)
mobile_ucr_reports.__doc__ = """``case-search/input-select1-select-commcare-reports-itemset-mobile-ucr``."""


def editor_appearance(prompt):
    """The appearance HQ's Case List page shows for a prompt (``case_claim.js::_getAppearance``): the stored
    ``appearance``, or none; a selection's lookup or Mobile UCR choice over it, by whether its itemset's
    ``instance_id`` names ``commcare-reports``; ``address`` where the stored appearance is; and the input type over
    all of them where it is a date, a date range or a checkbox. Nova's reader reads it alike
    (``search/prompts.ts::editorAppearance``)."""
    stored = prompt.get("appearance")
    appearance = stored if isinstance(stored, str) else ""
    input_ = prompt.get("input_")
    if input_ in ("select1", "select"):
        itemset = prompt.get("itemset")
        instance_id = itemset.get("instance_id") if isinstance(itemset, dict) else None
        appearance = (
            "report_fixture"
            if isinstance(instance_id, str) and "commcare-reports" in instance_id
            else "lookup_table_fixture"
        )
    if stored == "address":
        appearance = "address"
    if input_ in ("date", "daterange", "checkbox"):
        appearance = input_
    return appearance


# The appearances HQ's Case List page shows that take no value another screen sends a prompt: every one but a plain
# text field and a lookup or Mobile UCR selection (``views/modules.py::_update_search_properties`` keeps a
# ``receiver_expression`` only for appearance ``fixture`` or none).
RECEIVER_REFUSED_APPEARANCES = frozenset({"barcode_scan", "address", "date", "daterange", "checkbox"})

def receiver_unbuilt(prompt):
    """HQ's build writes ``receive`` only for a prompt with no appearance or with a choice list
    (``remote_requests.py::build_query_prompts``: ``if not prop.appearance or prop.itemset.nodeset``), so beside a
    stored appearance and no choice list the ``receiver_expression`` reaches no runtime: the INERT
    ``case-search/receiver-expression-hq-s-build-never-writes``."""
    appearance = prompt.get("appearance")
    itemset = prompt.get("itemset")
    nodeset = itemset.get("nodeset") if isinstance(itemset, dict) else None
    return isinstance(appearance, str) and appearance != "" and not (isinstance(nodeset, str) and nodeset)


receiver_on_another_appearance = _prompt_reader(
    lambda prompt: (
        prompt.get("receiver_expression") not in (None, "")
        and editor_appearance(prompt) in RECEIVER_REFUSED_APPEARANCES
        and not receiver_unbuilt(prompt)
    )
)
receiver_on_another_appearance.__doc__ = """``case-search/receiver-expression-on-a-prompt-whose-editor-…``: a
``receiver_expression`` holding text, which HQ's build writes, on a prompt whose appearance in HQ's Case List page is
neither a plain text field nor a lookup or Mobile UCR selection (``editor_appearance``); a blank one is no value, one
HQ's build never writes is INERT (``receiver_unbuilt``), and on any other prompt the expression is
``case-search/receiver-expression``'s."""

ADDRESS_TOPIC_PART = r"[A-Za-z0-9_-􏿿]+"
ADDRESS_TOPIC = re.compile(rf"{ADDRESS_TOPIC_PART}(?:\|\|{ADDRESS_TOPIC_PART})*")
ADDRESS_RECEIVE_SELECTOR = re.compile(rf'({ADDRESS_TOPIC_PART})-([^"\\\r\n\f-]*)(?:-([^"\\\r\n\f]*))?')
ADDRESS_MESSAGE_PARTS = frozenset({
    "full", "geopoint", "street", "city", "district", "county", "zipcode", "postcode", "region",
    "state_long", "state_short", "us_state", "us_state_short", "country", "country_short",
})


def _address_receiver_widget(prompt):
    if prompt.get("is_group"):
        return None
    appearance = editor_appearance(prompt)
    if appearance == "" and not prompt.get("input_"):
        return "text"
    itemset = prompt.get("itemset")
    nodeset = itemset.get("nodeset") if isinstance(itemset, dict) else None
    if appearance == "lookup_table_fixture" and isinstance(nodeset, str) and nodeset:
        return "choice"
    return None


def _has_address_publisher(config, topic):
    # The built prompt subscribes independently of default values or the service that receives the Search.
    return any(
        row.get("name") == topic and not row.get("is_group")
        and (row.get("input_") == "address" or (row.get("appearance") == "address" and not row.get("input_")))
        for row in config.get("properties") or [] if isinstance(row, dict)
    )


def _active_address_receive(config, prompt):
    if prompt is None or prompt.get("is_group"):
        return None
    if editor_appearance(prompt) in RECEIVER_REFUSED_APPEARANCES:
        return None
    value = prompt.get("receiver_expression")
    selector = ADDRESS_RECEIVE_SELECTOR.fullmatch(value) if isinstance(value, str) else None
    return selector if selector is not None and _has_address_publisher(config, selector[1]) else None


def unmatched_address_receive_topic(use, manifest):
    """The pinned query subscribes to the entire topic since it has no hyphen."""
    at, config = _search(use)
    if config is None:
        return None
    prompt = at.nearest("CaseSearchProperty")
    if at.key != "receiver_expression" or prompt is None or _address_receiver_widget(prompt) not in ("text", "choice"):
        return False
    topic = prompt.get("receiver_expression")
    if not isinstance(topic, str) or not ADDRESS_TOPIC.fullmatch(topic):
        return False
    return not any(
        row.get("name") == topic and not row.get("is_group")
        and (row.get("input_") == "address" or (row.get("appearance") == "address" and not row.get("input_")))
        for row in config.get("properties") or [] if isinstance(row, dict)
    )

def _address_receiver_suffix(use):
    at, config = _search(use)
    if config is None:
        return None
    prompt = at.nearest("CaseSearchProperty")
    if at.key != "receiver_expression" or prompt is None or _address_receiver_widget(prompt) != "text":
        return None
    value = prompt.get("receiver_expression")
    selector = (
        re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)-([A-Za-z_][A-Za-z0-9_]*)-[A-Za-z_][A-Za-z0-9_]*", value)
        if isinstance(value, str) else None
    )
    if selector is not None and _has_address_publisher(config, selector[1]):
        return selector, at, config


def address_receiver_unused_suffix(use, manifest):
    parts = _address_receiver_suffix(use)
    if parts is None:
        return False
    selector, at, config = parts
    shortened = f"{selector[1]}-{selector[2]}"
    return selector[2] in ADDRESS_MESSAGE_PARTS and not any(
        row is not at.owner and isinstance(row, dict)
        and isinstance(value := row.get("receiver_expression"), str)
        and (value == shortened or value.startswith(shortened + "-"))
        for row in config.get("properties") or []
    )


ADDRESS_OBJECT_MEMBERS = frozenset({
    "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__", "__proto__",
    "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString",
    "toString", "valueOf",
})


def _subscribed_text_component(use):
    at, config = _search(use)
    if config is None:
        return None
    prompt = at.nearest("CaseSearchProperty")
    if at.key != "receiver_expression" or prompt is None or _address_receiver_widget(prompt) != "text":
        return None
    value = prompt.get("receiver_expression")
    if not isinstance(value, str):
        return None
    selector = ADDRESS_RECEIVE_SELECTOR.fullmatch(value)
    if selector is not None and "||" not in selector[2] and _has_address_publisher(config, selector[1]):
        return selector[2]
    return None


def address_receiver_clears_text(use, manifest):
    component = _subscribed_text_component(use)
    return (
        component is not None
        and component not in ADDRESS_MESSAGE_PARTS
        and component not in ADDRESS_OBJECT_MEMBERS
    )


def address_receiver_reserved_component(use, manifest):
    return _subscribed_text_component(use) in ADDRESS_OBJECT_MEMBERS


_ADDRESS_EVENT_TYPES = {
    "mouseenter": "mouseover", "mouseleave": "mouseout",
    "pointerenter": "pointerover", "pointerleave": "pointerout",
}
_ADDRESS_SETUP_EVENTS = {"textchange", "hastext", "notext", "mousewheel"}


def _address_event_type(topic):
    event = topic.split(".", 1)[0]
    return _ADDRESS_EVENT_TYPES.get(event, event)


def _address_subscribe(config, selector):
    subjects = re.findall(r"[^\t\r\n\f ]+", selector.partition("-")[0])
    event_types = {_address_event_type(subject) for subject in subjects}
    publishers = {
        (row["name"], _address_event_type(row["name"]))
        for row in config.get("properties") or []
        if isinstance(row, dict) and isinstance(row.get("name"), str) and not row.get("is_group")
        and (row.get("input_") == "address" or (row.get("appearance") == "address" and not row.get("input_")))
    }
    safe = all(subject.split(".", 1)[0] and not re.search(r"[\[\]{}()*+?^$|\\]", subject.partition(".")[2])
               for subject in subjects)
    return subjects, {name for name, event in publishers if event in event_types}, safe and not event_types & _ADDRESS_SETUP_EVENTS


def _saved_address_subscription(use):
    at, config = _search(use)
    if config is None:
        return None
    prompt = at.nearest("CaseSearchProperty")
    if at.key != "receiver_expression" or prompt is None or _address_receiver_widget(prompt) is None:
        return None
    value = prompt.get("receiver_expression")
    return (value, config) if isinstance(value, str) and value else None


def address_receive_outside_selector(use, manifest):
    saved = _saved_address_subscription(use)
    if saved is None:
        return False
    value, config = saved
    _, _, safe = _address_subscribe(config, value)
    return not address_subscription_prevents_web_search_opening(use, manifest) and (
            not safe or ADDRESS_RECEIVE_SELECTOR.fullmatch(value) is None
            and not ADDRESS_TOPIC.fullmatch(value)
            and not address_receive_without_component(use, manifest)
            and not address_receiver_combined_events(use, manifest)
            and not address_receiver_dormant_subscription(use, manifest))


def address_subscription_prevents_web_search_opening(use, manifest):
    saved = _saved_address_subscription(use)
    if saved is None:
        return False
    selector, config = saved
    topics, _, _ = _address_subscribe(config, selector)
    return any(_address_event_type(topic) in _ADDRESS_SETUP_EVENTS for topic in topics)


def address_receiver_combined_events(use, manifest):
    saved = _saved_address_subscription(use)
    if saved is None:
        return False
    selector, config = saved
    if any(char in selector for char in '"\\\r\n\f'):
        return False
    topic, sep, remaining = selector.partition("-")
    _, publishers, safe = _address_subscribe(config, selector)
    if not sep or not safe or not publishers or not (
        re.search(r"[.\t ]", topic) or any(name != topic for name in publishers)
    ):
        return False
    parts = remaining.split("-", 1)[0].split("||")
    return not ADDRESS_OBJECT_MEMBERS.intersection(parts)


def address_receiver_dormant_subscription(use, manifest):
    saved = _saved_address_subscription(use)
    if saved is None:
        return False
    selector, config = saved
    topics, publishers, safe = _address_subscribe(config, selector)
    return (safe and not publishers and "\x00" not in selector and not ADDRESS_TOPIC.fullmatch(selector)
            and all(topic.split(".", 1)[0] not in ADDRESS_OBJECT_MEMBERS for topic in topics)
            and ADDRESS_RECEIVE_SELECTOR.fullmatch(selector) is None)


def address_receiver_retains_suffix(use, manifest):
    parts = _address_receiver_suffix(use)
    if parts is None:
        return False
    selector, _, _ = parts
    # Shortening to an existing selector would join unrelated control groups in query.js.
    return selector[2] in ADDRESS_MESSAGE_PARTS and not address_receiver_unused_suffix(use, manifest)



def address_receive_without_component(use, manifest):
    """The native handler tries to split an absent component when an address arrives."""
    saved = _saved_address_subscription(use)
    if saved is None:
        return False
    selector, config = saved
    _, publishers, safe = _address_subscribe(config, selector)
    return "-" not in selector and safe and bool(publishers)


def wrong_address_positions(options):
    """Model the Web Apps option dictionary and compare query.js's actual assigned key on a unique label or miss."""
    labels = {key: label.strip() for key, label in options if key != "__proto__"}
    if "-1" in labels:
        return True
    integers = sorted(int(key) for key in labels
                      if key.isascii() and key.isdecimal() and len(key) <= 10
                      and str(int(key)) == key and int(key) < 4294967295)
    numeric = {str(key) for key in integers}
    ordered = [str(key) for key in integers] + [key for key in labels if key not in numeric]
    counts = Counter(labels.values())
    return any(label and counts[label] == 1 and key != str(position)
               for position, key in enumerate(ordered) for label in [labels[key]])


def single_choice_receives_from_address(use, manifest):
    """A single-choice control with a live subscription uses its Web Apps position semantics on any fixture."""
    at, config = _search(use)
    if config is None:
        return None
    prompt = at.nearest("CaseSearchProperty")
    if not (at.key == "receiver_expression" and prompt is not None
            and prompt.get("input_") == "select1" and _active_address_receive(config, prompt) is not None):
        return False
    selector = _active_address_receive(config, prompt)
    return not ADDRESS_OBJECT_MEMBERS.intersection(selector[2].split("||")) and not address_receiver_shared_with_choice(use, manifest)


def address_receiver_shared_with_choice(use, manifest):
    """Web Apps query.js reselects every receiver with the same attribute, then handles the entire match
    as one input or one list. A shared selector that includes a choice uses the group assignment rule."""
    at, config = _search(use)
    if config is None:
        return None
    prompt = at.nearest("CaseSearchProperty")
    if at.key != "receiver_expression" or prompt is None or _address_receiver_widget(prompt) is None:
        return False
    selector = _active_address_receive(config, prompt)
    if selector is None or ADDRESS_OBJECT_MEMBERS.intersection(selector[2].split("||")):
        return False
    widgets = [
        widget for row in config.get("properties") or []
        if isinstance(row, dict) and row.get("receiver_expression") == selector[0]
        and (widget := _address_receiver_widget(row)) is not None
    ]
    return len(widgets) > 1 and "choice" in widgets


# The input types a runtime names (commcare-core ``QueryPrompt.INPUT_TYPE_*``): the six Formplayer supports
# (``QueryScreen.getSupportedPrompts``), of which Android supports three (``QueryRequestActivity``).
RUNTIME_PROMPT_INPUTS = frozenset({"select1", "select", "date", "daterange", "checkbox", "address"})


def input_no_runtime_names(use, manifest):
    """``case-search/input-no-runtime-names``: a prompt's input type no runtime names, read on the stored
    prompt's ``input_`` (an app JSON) or on the suite prompt's ``input`` (Core's ``QueryPromptParser``)."""
    json_at = _json(use)
    if json_at is not None:
        prompt = json_at.nearest("CaseSearchProperty")
        if prompt is None:
            return None
        value = prompt.get("input_")
    else:
        xml_at = _xml(use)
        if xml_at is None or _local(xml_at.element) != "prompt":
            return None
        value = xml_at.element.get("input")
    return value not in (None, "") and value not in RUNTIME_PROMPT_INPUTS


SEARCH_BUTTON_LABEL = {"en": "Search All Cases"}


def other_search_button_label(use, manifest):
    """``case-search/search-button-label-any-other-value``: a ``search_button_label`` other than HQ's
    default ``{en: Search All Cases}`` (``CaseSearch`` model)."""
    at, config = _search(use)
    if config is None:
        return None
    label = config.get("search_button_label")
    return label is not None and label != SEARCH_BUTTON_LABEL


def _instance_ids_read(text):
    """The ids an expression reads with ``instance('<id>')``, through Core's lexer (``Lexer.lex``), in reading order;
    None where the lexer does not read the text."""
    found = xpath_tokens(text or "")
    if found is None:
        return None
    ids = []
    for index, token in enumerate(found[:-3]):
        if (
            token.kind == "QNAME"
            and token.text == "instance"
            and found[index + 1].kind == "LPAREN"
            and found[index + 2].kind == "STR"
            and found[index + 3].kind == "RPAREN"
        ):
            read = found[index + 2].text[1:-1]
            if read not in ids:
                ids.append(read)
    return ids


def _missing_search_answers(text, supplied):
    """RemoteQuerySessionManager.getEvaluationContextWithUserInputInstance installs the current
    query's id and the legacy alias. A completed inline query on the same frame may supply another
    named set of answers. Strings sent to HQ never read device instances."""
    if not isinstance(text, str) or "search-input:results" not in text:
        return False
    tree = expression_tree(text)
    if not tree:
        return None

    def missing(key):
        return ((key == "search-input:results" or key.startswith("search-input:results:"))
                and key.partition(":")[2] not in supplied)

    def visit(node):
        """(May access a missing instance, fixed truth, fixed scalar).

        QueryPrompt and the data reference run on the device. XPathIfFunc, XPathCondFunc and
        XPathBoolExpr skip unselected operands. Only a guard independent of the worker's answers
        can permanently disable a read, including after a different answer is entered.
        """
        kind = node[0]
        unknown = (False, None, None)
        if kind == "text":
            return False, bool(node[1]), node[1]
        if kind == "number":
            number = float(node[1])
            return False, abs(number) > 1e-12, number
        if kind == "negative":
            reads, _, value = visit(node[1])
            return (reads, abs(value) > 1e-12, -value) if isinstance(value, float) else (reads, None, None)
        if kind == "path":
            root = node[1]
            reads = root.startswith("instance:") and missing(root.partition(":")[2])
            return reads or any(visit(child)[0] for child in node[3]), None, None
        if kind == "binary":
            _, op, left, right = node
            reads, truth, a = visit(left)
            if op in {"and", "or"} and truth is (op == "or"):
                return reads, truth, None
            other, second, b = visit(right)
            result = None
            if op in {"and", "or"}:
                if truth is not None or second is (op == "or"):
                    result = second
            elif isinstance(a, str) and isinstance(b, str) and op in {"=", "!="}:
                result = (a == b) == (op == "=")
            elif isinstance(a, float) and isinstance(b, float):
                equal = abs(a - b) < 1e-12  # XPathEqExpr
                result = {"=": equal, "!=": not equal, "<": a < b, "<=": a <= b, ">": a > b, ">=": a >= b}.get(op)
            return reads or other, result, None
        if kind != "call":
            return unknown
        _, name, args = node
        if name == "instance" and len(args) == 1 and args[0][0] == "text":
            return missing(args[0][1]), None, None
        if name in {"true", "false"} and not args:
            return False, name == "true", None
        if name == "not" and len(args) == 1:
            reads, truth, _ = visit(args[0])
            return reads, None if truth is None else not truth, None
        if name in {"if", "cond"} and len(args) >= 3 and len(args) % 2 == 1:
            outcomes = set()
            for index in range(0, len(args), 2):
                reads, test, _ = visit(args[index])
                if reads:
                    return True, None, None
                if index + 1 == len(args):
                    outcomes.add(test)
                    break
                if test is False:
                    continue
                reads, choice, _ = visit(args[index + 1])
                if reads:
                    return True, None, None
                outcomes.add(choice)
                if test is True:
                    break
            return False, outcomes.pop() if len(outcomes) == 1 else None, None
        operands = [visit(child) for child in args]
        if name == "concat" and all(isinstance(value, str) for _, _, value in operands):
            return False, None, "".join(value for _, _, value in operands)
        return any(reads for reads, _, _ in operands), None, None

    return visit(tree)[0]


def _search_supplied_names(at, config):
    """CaseSearch.get_instance_name and the parent selections in get_select_chain_with_sessions."""
    module = at.nearest(*MODULES)
    # entries.py uses the standalone storage instance while the inline preference is dormant.
    names = {"results:" + (config.get("instance_name") or "inline") if module and _inline_search(module) else "results"}
    seen = set()
    while module and (module.get("parent_select") or {}).get("active"):
        parent = module["parent_select"].get("module_id")
        if parent in seen:
            break
        seen.add(parent)
        module = at.app.modules_by_id.get(parent)
        if module and _inline_search(module):
            names.add("results:" + (module["search_config"].get("instance_name") or "inline"))
    return names


def missing_answers_in_search_check(use, manifest):
    at, config = _search(use)
    prompt = at.nearest("CaseSearchProperty") if config is not None else None
    if prompt is None or at.key != "test" or prompt.get("hidden") or _address_field(prompt):
        return False
    checks = _validations(prompt)
    if at.owner is not prompt.get("required") and (not checks or at.owner is not checks[0]):
        return False
    return _missing_search_answers(at.value, _search_supplied_names(at, config))


def missing_answers_in_search_filter(use, manifest):
    at, config = _search(use)
    if config is not None:
        row = at.nearest("DefaultCaseSearchProperty")
        if row is None or row.get("property") != "_xpath_query":
            return False
        return _missing_search_answers(row.get("defaultValue"), _search_supplied_names(at, config))
    data = _suite_search_child(use, "data", "key")
    if data is None or data.get("key") != "_xpath_query":
        return False
    query = data.getparent()
    supplied = {query.get("storage-instance") or "results"}
    supplied.update(item.get("storage-instance") for item in query.itersiblings(preceding=True)
                    if _local(item) == "query")
    return _missing_search_answers(data.get("ref"), supplied)


def search_button_reads_what_the_list_does_not_load(use, manifest):
    """``case-search/search-button-display-condition-reading-what-the-case-list-does-not-load``: a Search action's
    ``relevant`` (the action whose frame pushes ``search_command.<menu>``) in a detail some entry shows as its list
    (``detail-select``), reading an instance one such entry does not declare. HQ declares an entry's instances from
    what its datums, details and frames read and never from an action's ``relevant``
    (``post_process/instances.py::_get_all_xpaths_for_entry``, ``xml_models.py::Detail.get_all_xpaths``), and Core
    evaluates the condition in the entry's scope (``Detail.getCustomActions``,
    ``CommCareSession.getEvaluationContext``), where an undeclared instance throws. Decided on a suite, the build
    that declares the entry's instances. An app JSON's ``search_button_display_condition`` alone does not say what
    HQ's build will declare beside it: on an app HQ made it is None, and an app Nova sends never holds the class,
    since Nova's gate admits only a condition every entry showing the list declares
    (``lib/commcare/suite/case-search/buttonCondition.ts``), so False."""
    json_at = _json(use)
    if json_at is not None:
        if json_at.key != "search_button_display_condition":
            return None
        return None if json_at.app is None or json_at.app.authored else False
    at = _xml(use, "runtime")
    if at is None or at.attribute != "relevant" or _local(at.element) != "action":
        return None
    action = at.element
    pushes = [
        _command_literal(command)
        for command in action.iter()
        if isinstance(command.tag, str) and _local(command) == "command"
    ]
    if not pushes or not all((pushed or "").startswith("search_command.") for pushed in pushes):
        return False
    detail = action.getparent()
    if detail is None or _local(detail) != "detail":
        return None
    read = _instance_ids_read(action.get("relevant"))
    if read is None:
        return None
    shown_in = [
        entry
        for entry in _children(at.document.root)
        if _local(entry) == "entry"
        and any(
            _local(datum) == "datum" and datum.get("detail-select") == detail.get("id")
            for session in _children(entry)
            if _local(session) == "session"
            for datum in _children(session)
        )
    ]
    if not shown_in:
        return None
    for entry in shown_in:
        declared = {child.get("id") for child in _children(entry) if _local(child) == "instance"}
        if any(instance_id not in declared for instance_id in read):
            return True
    return False


def list_first_with_web_apps(use, manifest):
    """``case-search/workflow-legacy-classic-auto-launch-false-in-an-app-with``: ``auto_launch: false`` on a
    module that offers search, in an app with ``cloudcare_enabled``. In a suite, a search action
    (``<action auto_launch>``) or query (``default_search``) whose action Core does not launch, in an app
    that declares Web Apps, which a suite does not say: None there."""
    at = use.at
    if isinstance(at, XmlAt):
        return None
    at = _json(use)
    if at is None:
        return None
    module = at.nearest(*MODULES)
    if module is None or not _offers_search(module):
        return False
    return not (module.get("search_config") or {}).get("auto_launch") and bool(at.app.doc.get("cloudcare_enabled"))


# Case lists and menus -----------------------------------------------------------------


def _column(use):
    """A use's case list column with its detail, its detail's kind (``short``, the case list; ``long``, the
    case detail) and its module: (at, column, detail, kind, module), or Nones."""
    at = _json(use)
    if at is None:
        return None, None, None, None, None
    column = at.nearest("DetailColumn")
    detail = at.nearest("Detail")
    module = at.nearest(*MODULES)
    kind = None
    if detail is not None:
        pair = at.nearest("DetailPair")
        if pair is not None:
            kind = next((name for name in ("short", "long") if pair.get(name) is detail), None)
    return at, column, detail, kind, module


def _columns(detail):
    return [column for column in (detail or {}).get("columns") or [] if isinstance(column, dict)]


def _column_reader(test):
    """A reader of a use's column (``test(at, column, detail, kind, module)``); a use on a detail's
    ``columns`` reads each of its columns."""

    def reader(use, manifest):
        at, column, detail, kind, module = _column(use)
        if detail is None:
            return None
        columns = [column] if column is not None else _columns(detail)
        verdicts = [test(at, each, detail, kind, module or {}) for each in columns]
        if any(verdicts):
            return True
        return None if any(verdict is None for verdict in verdicts) else False

    return reader


def _format(column):
    return column.get("format") or ""


def _keys_of(column):
    return [item.get("key") for item in column.get("enum") or [] if isinstance(item, dict)]


def format_reader(slug):
    reader = _column_reader(lambda at, column, detail, kind, module: _format(column) == slug)
    reader.__doc__ = f"A column whose format is ``{slug}``."
    return reader


def _in_product_details(detail, module):
    """Whether a detail is one of an advanced module's product details (``AdvancedModule.product_details``)."""
    details = module.get("product_details")
    return isinstance(details, dict) and any(details.get(name) is detail for name in ("short", "long"))


product = _column_reader(
    lambda at, column, detail, kind, module: (
        column.get("model") == "product" and not _in_product_details(detail, module)
    )
)
product.__doc__ = """``menus-and-case-lists/model-product``: a case list or case detail column whose ``model`` is
``product``. A column of an advanced module's product details is in no such class: those details are judged whole,
equal to the single ``name`` column ``AdvancedModule.new_module`` writes or differing from it
(``differs_from_the_default``)."""


def _json_equal(a, b):
    """JSON equality as HQ's properties read it: numbers by value, a boolean never a number."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_json_equal(a[key], b[key]) for key in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_json_equal(x, y) for x, y in zip(a, b, strict=True))
    return type(a) is type(b) and a == b


def _at_schema_defaults(manifest, cls, value, aside):
    """Whether every key of a schema object but those ``aside`` holds its class's default (the surface's
    ``schema:<cls>.<key>`` item). A key the class does not declare is the undeclared-key catch-all's, read there."""
    for key, held in value.items():
        if key in aside:
            continue
        item = manifest.item(f"schema:{cls}.{key}")
        if item is None or not item.get("declared") or "default" not in item:
            continue
        if not _json_equal(held, item["default"]):
            return False
    return True


# The one product column ``AdvancedModule.new_module`` writes, beside its ``header`` (``Product`` in the app's
# language).
DEFAULT_PRODUCT_COLUMN = {"field": "name", "model": "product", "format": "plain"}


def differs_from_the_default(use, manifest):
    """``menus-and-case-lists/advancedmodule-product-details-differing-from-the-default``: an advanced module's
    ``product_details`` other than the ones ``AdvancedModule.new_module`` writes: a short detail of one plain
    ``name`` column over the product headed ``Product`` in one language, and a long detail with no column, each
    detail's other settings at ``Detail``'s defaults (its ``display`` the name ``DetailPair.wrap`` gives it). The
    column's ``graph_configuration`` is aside, since HQ's build reads it only of a ``graph`` column
    (``detail_screen.py::Graph``). CommCare Supply builds its product list from them
    (``AdvancedModule.get_details``)."""
    at = _json(use)
    if at is None:
        return None
    module = at.nearest(*MODULES)
    if module is None:
        return None
    details = module.get("product_details")
    if not isinstance(details, dict):
        return True
    for name in ("short", "long"):
        detail = details.get(name)
        if not isinstance(detail, dict) or detail.get("display") not in (None, name):
            return True
        if not _at_schema_defaults(manifest, "Detail", detail, {"columns", "display"}):
            return True
    if details["long"].get("columns"):
        return True
    columns = details["short"].get("columns") or []
    if len(columns) != 1 or not isinstance(columns[0], dict):
        return True
    (column,) = columns
    if any(column.get(key) != value for key, value in DEFAULT_PRODUCT_COLUMN.items()):
        return True
    if list((column.get("header") or {}).values()) != ["Product"]:
        return True
    aside = {*DEFAULT_PRODUCT_COLUMN, "header", "graph_configuration"}
    return not _at_schema_defaults(manifest, "DetailColumn", column, aside)


# Basic and shadow modules refuse the build. Advanced modules bypass the
# check and emit no action. Both source shapes need an endpoint.
clickable_icon_list_empty = _column_reader(
    lambda at, column, detail, kind, module: (
        _format(column) == "clickable-icon" and kind == "short" and not column.get("endpoint_action_id")
    )
)
clickable_icon_list_empty.__doc__ = """``menus-and-case-lists/16p-clickable-icon-with-an-empty-endpoint-action-id-…``:
the column, read on each use of its keys, its icon mapping (``enum``) among them, which HQ's build reads of a
clickable icon (``detail_screen.py::ClickableIcon``) and which the column editor's extras on another format are not."""

clickable_icon_on_detail = _column_reader(
    lambda at, column, detail, kind, module: _format(column) == "clickable-icon" and kind == "long"
)
clickable_icon_on_detail.__doc__ = """``menus-and-case-lists/16pp-clickable-icon-on-the-case-detail-…``: the
column, read on each use of its keys, its icon mapping (``enum``) among them."""


NAMED_TILE_FIELDS = frozenset(
    f"{position}_{content}"
    for position in ("top_left", "top_right", "middle_left", "middle_right", "bottom_left")
    for content in ("image", "text")
)


def _unusable_clickable_icon(at, column, detail, kind, module):
    if _format(column) != "clickable-icon" or kind != "short" or not column.get("endpoint_action_id"):
        return False
    endpoint = column["endpoint_action_id"]
    grouping = detail.get("case_tile_group")
    if isinstance(grouping, dict):
        identifier = grouping.get("index_identifier")
        template = detail.get("case_tile_template")
        if (template in ("custom", "icon_text_grid") and isinstance(identifier, str)
                and (_tile_group_connection_attribute(identifier)
                     or _tile_filtered_connection(identifier) or _tile_wildcard_or_position(identifier))):
            if template == "icon_text_grid":
                assigned = {value for col in _columns(detail) if isinstance(value := col.get("case_tile_field"), str)}
                if not NAMED_TILE_FIELDS <= assigned:
                    return None
            return True
        row, header = column.get("grid_y"), grouping.get("header_rows")
        if template == "custom" and isinstance(row, int) and isinstance(header, int) and 0 <= header <= row:
            # The Web Apps handler uses the body cell's ordinal to index the
            # heading's fields. Unequal geometry can still pair the actions.
            placed = [
                field for field in _columns(detail)
                if _format(field) != "filter" and _tile_box(field) is not None
            ]
            heading = [field for field in placed if field["grid_y"] < header]
            body = [field for field in placed if field["grid_y"] >= header]
            position = next((i for i, field in enumerate(body) if field is column), None)
            if position is None:
                return None
            paired = heading[position] if position < len(heading) else None
            if not paired or _format(paired) != "clickable-icon" or not paired.get("endpoint_action_id"):
                return True
            if _unusable_clickable_icon(at, paired, detail, kind, module) is True:
                return True
    targets = [
        (owner, form)
        for owner in at.app.modules
        for form in owner.get("forms") or []
        if isinstance(form, dict) and form.get("session_endpoint_id") == endpoint
    ]
    if not targets:
        return True
    if len(targets) != 1:
        return True
    owner, target = targets[0]
    if target.get("doc_type") == "Form" and target.get("requires") != "case":
        return True
    if owner.get("case_type") != module.get("case_type"):
        # The action's target type can be a related record selected by the grouped header.
        return None
    xform = at.app.xform(target)
    if xform is None:
        return None
    body = next((node for node in xform.root if _local(node) == "body"), None)
    if body is None:
        return True
    for label in body.iter():
        if not isinstance(label.tag, str) or _local(label) != "label":
            continue
        if not re.fullmatch(r"jr:itext\(\s*(['\"])Pragma-Submit-Automatically\1\s*\)", label.get("ref") or ""):
            continue
        if _local(label.getparent()) in ("group", "repeat"):
            continue
        if (not grouping and target.get("doc_type") == "Form"
                and target.get("requires") == "case"
                and not (owner.get("parent_select") or {}).get("active")
                and not (owner.get("case_details") or {}).get("short", {}).get("multi_select")):
            return False
        return None
    return True


_unusable_clickable_icon_in_source = _column_reader(_unusable_clickable_icon)


def clickable_icon_unusable(use, manifest):
    """A case-list icon missing a case-requiring form with a leaf label that
    sets Pragma-Submit-Automatically, which HQ requires before offering the endpoint in its Case List editor.

    In a suite, Core reads the action from a direct ``endpoint_action`` child of
    the field (``DetailFieldParser.parseEndpointAction``). Widths and template
    forms appear on ordinary fields too. The suite alone does not include the
    target form's automatic-submission label.
    """
    at = _xml(use, "runtime")
    if at is None:
        return _unusable_clickable_icon_in_source(use, manifest)
    field = at.element.getparent()
    if field is None or _local(field) != "field":
        return None
    actions = [child for child in _children(field) if _local(child) == "endpoint_action"]
    if not actions:
        return False
    if any(not action.get("endpoint_id") for action in actions):
        return True
    return None

# Characters HQ's mapping editor marks in a translatable-enum key (ui-element-key-val-mapping.js::hasBadXML):
# anything outside [A-Za-z0-9_-].
TRANSLATABLE_KEY = re.compile(r"[A-Za-z0-9_-]*", re.ASCII)

translatable_enum_key_grammar = _column_reader(
    lambda at, column, detail, kind, module: (
        _format(column) == "translatable-enum"
        and any(not TRANSLATABLE_KEY.fullmatch(str(key or "")) for key in _keys_of(column))
    )
)
translatable_enum_key_grammar.__doc__ = """``menus-and-case-lists/21p-translatable-enum-key-outside-a-za-z0-9``."""

translatable_enum_over_relation = _column_reader(
    lambda at, column, detail, kind, module: (
        _format(column) == "translatable-enum"
        and not column.get("useXpathExpression")
        and "/" in str(column.get("field") or "")
        and _offers_search(module)
    )
)
translatable_enum_over_relation.__doc__ = (
    """``menus-and-case-lists/translatable-enum-on-a-column-that-is-not-a-calculated-property-…``."""
)

translatable_text_on_owner_name = _column_reader(
    lambda at, column, detail, kind, module: (
        _format(column) == "translatable-enum"
        and not column.get("useXpathExpression")
        and isinstance(field := column.get("field"), str)
        and PROPERTY_NAME.fullmatch(field) is not None
        and ":" not in field and field.split("/")[-1] == "#owner_name"
        and not ("/" in field and _offers_search(module))
    )
)

enum_xml_special_key = _column_reader(
    lambda at, column, detail, kind, module: (
        _format(column) == "enum" and any(any(mark in str(key or "") for mark in "&<>\"'") for key in _keys_of(column))
    )
)
enum_xml_special_key.__doc__ = (
    """``menus-and-case-lists/5p-enum-key-containing``: an ``enum`` key holding ``& < > " '``."""
)

MAPPING_FORMATS = frozenset({"enum", "enum-image", "conditional-enum", "translatable-enum"})

mapping_with_shared_key = _column_reader(
    lambda at, column, detail, kind, module: (
        _format(column) in MAPPING_FORMATS and len(_keys_of(column)) != len(set(_keys_of(column)))
    )
)
mapping_with_shared_key.__doc__ = (
    """``menus-and-case-lists/an-enum-enum-image-conditional-enum-or-translatable-enum-column``."""
)

# The time-ago intervals HQ's column editor offers (details/bootstrap5/column.js time_ago_extra, with utils.js
# TIME_AGO).
TIME_AGO_INTERVALS = (365.25, 365.25 / 12, 7.0, 1.0, -1.0, -7.0, -365.25 / 12)

# The escapes Core's ``format-date`` formats (``DateUtils.format``); it raises on any other, and on a pattern that
# ends with ``%``.
CORE_DATE_ESCAPES = frozenset("%YymnBbdeHhMS3AawZ")


def core_formats(pattern):
    """Whether Core's ``format-date`` formats a pattern (``DateUtils.format``): every ``%`` followed by an escape it
    reads."""
    index = 0
    while index < len(pattern):
        if pattern[index] == "%":
            if index + 1 >= len(pattern) or pattern[index + 1] not in CORE_DATE_ESCAPES:
                return False
            index += 2
        else:
            index += 1
    return True


def _unformatted_date(at, column, detail, kind, module):
    pattern = column.get("date_format")
    return _format(column) == "date" and (not isinstance(pattern, str) or not pattern or not core_formats(pattern))


date_with_another_pattern = _column_reader(_unformatted_date)
date_with_another_pattern.__doc__ = """``menus-and-case-lists/2p-date-any-other-date-format``: a date column whose
pattern HQ's build hands Core's ``format-date`` (``detail_screen.py::Date``) and Core does not format
(``core_formats``), or no pattern, which shows no date. A pattern HQ's menu does not offer that Core formats is
the HELD row's: HQ's Case List page keeps it (``ui-element-select.js::Select.val``)."""


def _interval_offered(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return False
    return number in TIME_AGO_INTERVALS


time_ago_with_another_interval = _column_reader(
    lambda at, column, detail, kind, module: (
        _format(column) == "time-ago" and not _interval_offered(column.get("time_ago_interval", 365.25))
    )
)
time_ago_with_another_interval.__doc__ = """``menus-and-case-lists/3p-time-ago-other-interval``."""

# Each geo format and the formats it needs beside it in its detail (the rows of formats 11 to 14).
GEO_DEPENDENCIES = {
    "geo-boundary": ("address",),
    "geo-boundary-color": ("address", "geo-boundary"),
    "geo-points": ("address",),
    "geo-points-colors": ("address", "geo-points"),
}

geo_without_dependency = _column_reader(
    lambda at, column, detail, kind, module: (
        _format(column) in GEO_DEPENDENCIES
        and any(
            needed not in {_format(other) for other in _columns(detail)} for needed in GEO_DEPENDENCIES[_format(column)]
        )
    )
)
geo_without_dependency.__doc__ = """``menus-and-case-lists/a-geo-column-without-the-column-it-depends-on``."""

# The formats whose own sort wins over a sort element's calculation (FormattedDetailColumn.sort_node).
OWN_SORT_FORMATS = frozenset(
    {"enum", "enum-image", "conditional-enum", "translatable-enum", "clickable-icon", "date", "time-ago", "distance"}
)
# A calculated column's sort field, as HQ's build reads it (util.py, with const.py's CALCULATED_SORT_FIELD_RX):
# Python's re.match, whose ``$`` also matches before a final newline.
CALCULATED_SORT_FIELD = re.compile(r"^_cc_calculated_(\d+)$")


def _sorts(detail):
    return [sort for sort in (detail or {}).get("sort_elements") or [] if isinstance(sort, dict)]


def _filter_changes_the_build(at, column, detail, kind, module):
    """24′ ``filter`` otherwise: a filter column that is the short detail's first with no sort elements, whose
    field a sort element names with no earlier column of that field, before a column a ``_cc_calculated_N``
    sort field names, or in a custom tile's slots."""
    if _format(column) != "filter":
        return False
    columns = _columns(detail)
    position = next(index for index, each in enumerate(columns) if each is column)
    sorts = _sorts(detail)
    if kind == "short" and position == 0 and not sorts:
        return True
    field = column.get("field")
    if any(sort.get("field") == field for sort in sorts) and not any(
        each.get("field") == field for each in columns[:position]
    ):
        return True
    for sort in sorts:
        matched = CALCULATED_SORT_FIELD.match(str(sort.get("field") or ""))
        if matched and int(matched.group(1)) > position:
            return True
    return detail.get("case_tile_template") == "custom" and column.get("grid_x") is not None


filter_changes_the_build = _column_reader(_filter_changes_the_build)
filter_changes_the_build.__doc__ = """``menus-and-case-lists/24p-filter-otherwise``."""

SINGLE_FORMATS = ("image", "geo-boundary", "geo-boundary-color", "geo-points", "geo-points-colors")


def _repeated_single_format(detail, column, single_formats):
    """Whether a detail holds a second column of one of ``single_formats``; for a use in a column, whether that
    column is of the repeated format, since the class is a fact about those columns and not their neighbours."""
    formats = [_format(one) for one in _columns(detail)]
    repeated = {single for single in single_formats if formats.count(single) > 1}
    return bool(repeated) if column is None else _format(column) in repeated


def several_of_one_format_basic(use, manifest):
    """``menus-and-case-lists/more-than-one-address-column-or-more-than-one-image-or-geo``: in a basic or
    shadow module's detail, a second ``image`` or geo column of one format, which the editor refuses; a
    second ``address`` fails HQ's build (``invalid tile configuration``). The source check also classifies
    the address columns of a retained mutation that has no build verdict."""
    at, column, detail, kind, module = _column(use)
    if detail is None:
        return None
    return (module or {}).get("doc_type") != "AdvancedModule" and _repeated_single_format(
        detail, column, (*SINGLE_FORMATS, "address")
    )


def several_of_one_format_advanced(use, manifest):
    """``menus-and-case-lists/more-than-one-image-or-geo-column-of-the-same-format-in-a-detail``."""
    at, column, detail, kind, module = _column(use)
    if detail is None:
        return None
    return (module or {}).get("doc_type") == "AdvancedModule" and _repeated_single_format(
        detail, column, SINGLE_FORMATS
    )


# HQ's editor's field check (details/utils.js::isValidPropertyName, and sort_rows.js::hasValidPropertyName for a
# calculated column's sort field): JavaScript's RegExp.test, whose ``^...$`` holds of the whole string, a final
# newline included, and whose ``\w`` and ``\d`` are ASCII; so each is matched whole here (``fullmatch``).
_WORD = r"[a-zA-Z][\w_-]*"
PROPERTY_NAME = re.compile(rf"({_WORD}:)*({_WORD}/)*#?{_WORD}", re.ASCII)
EDITOR_CALCULATED_SORT_FIELD = re.compile(r"_cc_calculated_(\d+)", re.ASCII)


def fails_property_name_check(use, manifest):
    """``menus-and-case-lists/field-failing-details-utils-js-isvalidpropertyname-non``: a non-calculated
    column's field, or a sort element's, that the editor's check refuses (a ``_cc_calculated_N`` sort field
    is its own row's)."""
    at = _json(use)
    if at is None:
        return None
    sort = at.nearest("SortElement")
    if sort is not None:
        field = str(sort.get("field") or "")
        return bool(field) and not EDITOR_CALCULATED_SORT_FIELD.fullmatch(field) and not PROPERTY_NAME.fullmatch(field)
    column = at.nearest("DetailColumn")
    if column is None:
        return None
    return not column.get("useXpathExpression") and not PROPERTY_NAME.fullmatch(str(column.get("field") or ""))


def explicit_property_prefix(use, manifest):
    """``menus-and-case-lists/property-x-or-prefix-x-with-a-prefix-hq-registers-no-generator``: a column field
    ``property:<x>`` (a ``detail-field-type:property`` use; another unregistered prefix is its own key)."""
    at, column, detail, kind, module = _column(use)
    if column is None:
        return None
    return str(column.get("field") or "").startswith("property:")


def case_id_element(use, manifest):
    """``menus-and-case-lists/case-id-as-a-property-column-s-field``: a non-calculated column whose field is
    ``case_id``, which HQ reads as a child element no case carries (``detail_screen.py::CASE_PROPERTY_MAP`` maps no
    ``case_id``)."""
    at, column, detail, kind, module = _column(use)
    if column is None:
        return None
    field = str(column.get("field") or "")
    return (not column.get("useXpathExpression") and PROPERTY_NAME.fullmatch(field) is not None
            and ":" not in field and not field.startswith("user/") and field.split("/")[-1] == "case_id")


def _custom_tile(detail):
    return detail.get("case_tile_template") == "custom"


def _case_list_tile(detail, kind):
    """Whether a detail is the case list's custom tile, whose cells the tile's cell classes read. A custom tile on
    the case detail is a class of its own (``menus-and-case-lists/long-detail-custom-tile-case-detail-laid-out-as-a-
    tile``), which takes its cells with it, as Nova's reader refuses it whole (``caseList/tile.ts::readTile``)."""
    return kind == "short" and _custom_tile(detail)


null_on_unplaced_tile = _column_reader(
    lambda at, column, detail, kind, module: (
        _case_list_tile(detail, kind) and (column.get("grid_x") is None or column.get("grid_y") is None)
    )
)
null_on_unplaced_tile.__doc__ = """``menus-and-case-lists/custom-tile-column-with-grid-null-unplaced``."""

null_font_size_on_tile = _column_reader(
    lambda at, column, detail, kind, module: (
        _case_list_tile(detail, kind) and "font_size" in column and column.get("font_size") is None
    )
)
null_font_size_on_tile.__doc__ = """``menus-and-case-lists/custom-tile-font-size-null``."""

null_alignment_on_placed_tile = _column_reader(
    lambda at, column, detail, kind, module: (
        _case_list_tile(detail, kind)
        and column.get("grid_x") is not None
        and column.get("grid_y") is not None
        and column.get("horizontal_align") is None
    )
)
null_alignment_on_placed_tile.__doc__ = (
    """``menus-and-case-lists/horizontal-align-null-on-a-placed-custom-tile-column``."""
)


def _tile_box(column):
    """A column's stored square on a custom tile (``grid_x``, ``grid_y``, ``width``, ``height``), or None where one
    of the four is no number."""
    box = tuple(column.get(key) for key in ("grid_x", "grid_y", "width", "height"))
    return box if all(isinstance(value, int) and not isinstance(value, bool) for value in box) else None


def _boxes_overlap(a, b):
    return a[0] < b[0] + b[2] and b[0] < a[0] + a[2] and a[1] < b[1] + b[3] and b[1] < a[1] + a[3]


def overlapping_tile_cells(use, manifest):
    """``menus-and-case-lists/custom-tile-cells-covering-the-same-square``: a placed cell of a menu's custom tile that
    covers a square another placed cell of the same tile covers: on the case list every column but a ``filter`` one
    (HQ's build writes no field for it, ``detail_screen.py::Filter``), on the case detail the columns of one tab
    (``DetailTab.starting_index`` starts each). HQ's build writes both cells as they are, and Nova's reader refuses
    each such cell (``caseList/tile.ts::overlappingCells``). A detail HQ's build never lays out as a menu's tile (one
    that is no custom tile, or no menu's own case list or detail) is out of the class; a use on the detail reads
    each of its columns."""
    at, column, detail, kind, module = _column(use)
    if detail is None:
        return None
    pair = (module or {}).get("case_details")
    if (
        not _custom_tile(detail)
        or kind not in ("short", "long")
        or not isinstance(pair, dict)
        or pair.get(kind) is not detail
    ):
        return False
    columns = _columns(detail)
    starts = sorted(
        tab["starting_index"]
        for tab in (detail.get("tabs") or [])
        if kind == "long"
        and isinstance(tab, dict)
        and isinstance(tab.get("starting_index"), int)
        and not isinstance(tab.get("starting_index"), bool)
    )
    placed = [
        (index, sum(1 for start in starts if start <= index), _tile_box(each))
        for index, each in enumerate(columns)
        if _format(each) != "filter"
    ]
    placed = [(index, group, box) for index, group, box in placed if box is not None]
    covering = {
        index
        for index, group, box in placed
        for other, other_group, other_box in placed
        if other != index and other_group == group and _boxes_overlap(box, other_box)
    }
    targets = [column] if column is not None else columns
    return any(index in covering for index, each in enumerate(columns) if any(each is one for one in targets))


def _added_child_types(app, case_type):
    """The child case types HQ's Case Detail page offers a data tab of ``case_type``'s menus: each type a basic
    form of a menu of that case type adds as a child case it does not close (``Application.get_subcase_types``,
    ``Form.get_subcase_types``)."""
    return {
        subcase.get("case_type")
        for module in app.modules
        if module.get("case_type") == case_type
        for form in module.get("forms") or []
        if isinstance(form, dict) and form.get("doc_type") == "Form"
        for subcase in ((form.get("actions") or {}).get("subcases") or [])
        if isinstance(subcase, dict)
        and subcase.get("case_type")
        and ((subcase.get("close_condition") or {}).get("type") or "never") == "never"
    }


def tab_child_type_no_form_adds(use, manifest):
    """``menus-and-case-lists/detail-tab-child-type-no-form-of-its-menu-s-case-type-adds``: a data tab's
    ``nodeset_case_type`` naming a type no basic form of a menu of the list's case type adds, which HQ's Case
    Detail page clears at its next save. Nova's reader refuses it (``caseList/index.ts::
    refuseTabChildTypesNoFormAdds``)."""
    at = _json(use)
    if at is None:
        return None
    tab = at.nearest("DetailTab")
    module = at.nearest(*MODULES)
    if tab is None or module is None:
        return None
    child = tab.get("nodeset_case_type")
    if tab.get("has_nodeset") is not True or not isinstance(child, str) or not child:
        return False
    return child not in _added_child_types(at.app, module.get("case_type"))


TILE_GRID = 12
# The fewest rows HQ's Case List and Case Detail pages offer a tile (``details/bootstrap5/screen.js``,
# ``caseTileRowMax = max(columns + 1, 7)``, so a bottom edge up to ``max(columns, 6)``).
TILE_MIN_ROWS = 6


def _offered_rows(detail, kind):
    """The rows HQ's page offers one detail's tile: ``max(n, 6)``, n its columns other than ``filter`` ones and, on
    the case detail (``long``), its tabs, which the page splices into its columns before it drops the filters
    (``screen.js``). Written from the page's source, not from Nova's (``caseList/tile.ts::screenTileRows``)."""
    columns = [column for column in (detail.get("columns") or []) if not isinstance(column, dict) or _format(column) != "filter"]
    tabs = detail.get("tabs") if kind == "long" else None
    return max(len(columns) + (len(tabs) if isinstance(tabs, list) else 0), TILE_MIN_ROWS)


def _grid_fit(box, rows):
    """Where a stored cell stands against the grid of its screen of ``rows`` rows (``caseList/tile.ts::gridFit``):
    ``outside`` for a cell starting left of or above the grid, spanning less than one square, or running past the
    twelfth column; ``past`` for one inside those columns whose bottom edge passes the rows HQ's page offers;
    ``fits`` otherwise, a cell past the twelfth row inside those rows among them (the HELD class
    ``menus-and-case-lists/custom-tile-cell-below-the-twelfth-row``, an allowing class no reader reads)."""
    x, y, width, height = box
    if x < 0 or y < 0 or width < 1 or height < 1 or x + width > TILE_GRID:
        return "outside"
    return "past" if y + height > rows else "fits"


def _width_zero_field_in_web_apps_grouped_tile_body(use, format):
    """A placed width-zero field that Web Apps still draws as text below a group heading."""
    at, column, detail, kind, module = _column(use)
    if at is None or at.key != "format" or column is None:
        return None
    if detail is None or module is None or not module.get("case_type") or not _case_list_tile(detail, kind):
        return False
    if not at.app.doc.get("cloudcare_enabled") or _format(column) != format:
        return False
    group = detail.get("case_tile_group")
    if not isinstance(group, dict):
        return False
    identifier, header_rows = group.get("index_identifier"), group.get("header_rows", 2)
    if not isinstance(identifier, str) or (
        not _tile_group_connection_name(identifier)
        and not _tile_group_connection_attribute(identifier)
        and not _tile_filtered_connection(identifier)
        and not _tile_wildcard_or_position(identifier)
    ):
        return False
    if type(header_rows) is not int or header_rows < 0:
        return False
    box = _tile_box(column)
    return box is not None and _grid_fit(box, _offered_rows(detail, kind)) == "fits" and box[1] >= header_rows


def invisible_in_web_apps_grouped_tile_body(use, manifest):
    return _width_zero_field_in_web_apps_grouped_tile_body(use, "invisible")


def address_in_web_apps_grouped_tile_body(use, manifest):
    return _width_zero_field_in_web_apps_grouped_tile_body(use, "address")


def _tile_cell_fit(fit):
    def reader(use, manifest):
        at, column, detail, kind, module = _column(use)
        if detail is None:
            return None
        pair = (module or {}).get("case_details")
        if (
            not _custom_tile(detail)
            or kind not in ("short", "long")
            or not isinstance(pair, dict)
            or pair.get(kind) is not detail
        ):
            return False
        targets = [column] if column is not None else _columns(detail)
        rows = _offered_rows(detail, kind)
        return any(
            _format(each) != "filter" and box is not None and _grid_fit(box, rows) == fit
            for each in targets
            for box in [_tile_box(each)]
        )

    return reader


tile_cell_outside_the_grid = _tile_cell_fit("outside")
tile_cell_outside_the_grid.__doc__ = """``menus-and-case-lists/custom-tile-cell-outside-the-grid``: a placed cell of a
menu's custom tile (its case list's or its case detail's, every column but a ``filter`` one) that starts left of or
above the grid, spans less than one square, or runs past the twelfth column. Nova's reader refuses each such cell
(``caseList/tile.ts::gridFit``). A detail HQ's build never lays out as a menu's tile is out of the class; a use on
the detail reads each of its columns."""

tile_cell_below_the_offered_rows = _tile_cell_fit("past")
tile_cell_below_the_offered_rows.__doc__ = """``menus-and-case-lists/custom-tile-cell-below-the-rows-hq-s-page-
offers``: a placed cell of a menu's custom tile, inside its twelve columns, whose bottom edge passes the rows HQ's
Case List or Case Detail page offers its screen, ``max(n, 6)`` (``_offered_rows``): the page's next save moves it
(as ``tile_cell_outside_the_grid`` reads its tile)."""


def _detail_reader(test):
    def reader(use, manifest):
        at, column, detail, kind, module = _column(use)
        if detail is None:
            return None
        return test(at, detail, kind, module or {})

    return reader


person_simple_on_list = _detail_reader(
    lambda at, detail, kind, module: kind == "short" and detail.get("case_tile_template") == "person_simple"
)
person_simple_on_list.__doc__ = """``menus-and-case-lists/detail-case-tile-template-person-simple``."""

not_custom_on_detail = _detail_reader(
    lambda at, detail, kind, module: kind == "long" and detail.get("case_tile_template") not in (None, "", "custom")
)
not_custom_on_detail.__doc__ = """``menus-and-case-lists/long-detail-non-custom-tile``."""


def _sorted_column(columns, field):
    """The column HQ's build attaches a sort element's field to (``util.py::get_sort_and_sort_only_columns``):
    the first column with that field, else, for a calculated column's sort field (``_cc_calculated_N``,
    ``CALCULATED_SORT_FIELD``), the column at that index; None where neither names one."""
    column = next((column for column in columns if column.get("field") == field), None)
    if column is not None:
        return column
    matched = CALCULATED_SORT_FIELD.match(str(field or ""))
    if matched and int(matched.group(1)) < len(columns):
        return columns[int(matched.group(1))]
    return None


def _case_order_type(tree, properties):
    """The type supplied by a case-row expression, when its operands establish one."""
    kind = tree[0]
    if kind == "number":
        return "number"
    if kind == "text":
        return "text"
    if kind == "path":
        prop = _bare_read(tree, "child")
        if prop == "*" or (
            tree[1] == "instance:casedb"
            and tree[4] == [["child", "casedb", 0], ["child", "case", 0]]
        ):
            return "collection"
        if prop is not None:
            data_type = properties.get(prop)
            return "number" if data_type in ("int", "decimal") else data_type or "scalar"
        if _bare_read(tree, "attribute") in ("case_id", "case_type"):
            return "text"
        if tree[1] == "instance:commcaresession" and _session_context_read(tree) in (
            "username", "userid",
        ):
            return "text"
        return None
    if kind == "negative":
        return "number" if _case_order_type(tree[1], properties) == "number" else None
    if kind == "binary":
        left, right = (_case_order_type(node, properties) for node in tree[2:])
        if left == right == "number" and tree[1] in ("+", "-", "*", "div", "mod"):
            return "number"
        if left == right and left in ("number", "text") and tree[1] in ("=", "!=", "<", "<=", ">", ">="):
            return "boolean"
        return None
    if kind == "call":
        args = [_case_order_type(node, properties) for node in tree[2]]
        # Core's XPathRandomFunc and XPathUuidFunc draw a number and text
        # respectively. XPathSleepFunc returns its second argument unchanged.
        if tree[1] == "random" and not args:
            return "number"
        if tree[1] == "uuid" and args in ([], ["number"]):
            return "text"
        if tree[1] == "sleep" and len(args) == 2 and args[0] in ("number", "text"):
            return args[1]
        if tree[1] == "concat" and len(args) >= 2 and all(arg not in (None, "collection") for arg in args):
            return "text"
        if tree[1] == "if" and len(args) == 3 and args[0] == "boolean" and args[1] == args[2]:
            return args[1]
    return None


def mapping_condition_outside_predicate(use, manifest):
    """``menus-and-case-lists/mapping-condition-outside-predicate``: a mapping key of a column whose format reads
    its keys as conditions (``observe/manifest.py::CONDITION_KEY_FORMATS``) that Core's parse refuses, so it is no
    condition a case meets (``lib/commcare/reader/expressions/findings.ts::parseIssueEntry``). A key with none of an
    expression's characters is a saved value, another class; a key Core parses may still read a value Nova has no
    binding for, which the key alone does not settle, so the class is decided by the parse only where it fails."""
    at, column, _, _, _ = _column(use)
    if at is None or column is None:
        return None
    if column.get("format") not in ("conditional-enum", "enum-image", "clickable-icon"):
        return False
    item = at.nearest("MappingItem")
    if item is None or not isinstance(item.get("key"), str):
        return None
    key = item["key"]
    if not any(character in key for character in "{}()[]=<>.\"'/"):
        return False
    field = column.get("field")
    properties = _case_properties(use)
    dot = None
    if not column.get("useXpathExpression") and isinstance(field, str) and field in properties:
        dot = _CASE_VALUE_TYPES.get(properties[field] or "text")
    return _scoped_verdict(at.app, key, lambda tree: _case_condition_type(tree, properties, dot) == "boolean")


# The value a case property of a declared type gives an expression of the selected case, as Nova's type checker reads
# it (``lib/domain/casePropertyTypes.ts``): a single choice compares as text, a multiple choice is read only by
# ``selected``, and a type this table leaves out (a date, a time, a place) is read by no rule these classes decide.
_CASE_VALUE_TYPES = {
    "text": "text",
    "single_select": "text",
    "multi_select": "choices",
    "int": "number",
    "decimal": "number",
}


def _case_properties(use):
    """The declared properties of the case type a use's case list reads (``_list_case_type``), by name with each one's
    type; empty where the type or the catalog is not known."""
    at = _json(use)
    case_type = _list_case_type(use)
    if at is None or case_type is None:
        return {}
    return (at.app.case_types or {}).get(case_type) or {}


def _case_condition_type(tree, properties, dot=None):
    """The type an expression of the selected case gives (``number``, ``text``, ``choices`` or ``boolean``), where its
    every part is one Nova's type checker types the same way: a literal, a bare read of a declared property of a
    type ``_CASE_VALUE_TYPES`` names (``.``, the column's own property, where ``dot`` gives its type), a comparison of
    two values of one type (an order of two numbers), ``and``/``or``/``not`` over truth values, arithmetic over
    numbers, ``concat`` of texts, ``selected`` of a property and a text, ``true()`` and ``false()``. None for anything else, which these
    classes leave undecided rather than guess."""
    kind = tree[0]
    if kind == "number":
        return "number"
    if kind == "text":
        return "text"
    if kind == "path":
        steps = tree[4]
        if dot is not None and tree[1] == "relative" and not tree[3] and [list(step) for step in steps] == [
            ["self", "node()", 0]
        ]:
            return dot
        prop = _bare_read(tree, "child")
        # A declared property with no type is text, as Nova's checker reads it (``data_type ?? "text"``).
        return None if prop is None or prop not in properties else _CASE_VALUE_TYPES.get(properties[prop] or "text")
    if kind == "negative":
        return "number" if _case_condition_type(tree[1], properties, dot) == "number" else None
    if kind == "binary":
        left, right = (_case_condition_type(node, properties, dot) for node in tree[2:])
        operator = tree[1]
        if operator in ("and", "or"):
            return "boolean" if left == right == "boolean" else None
        if operator in ("=", "!="):
            return "boolean" if left == right and left in ("number", "text") else None
        if operator in ("<", "<=", ">", ">="):
            return "boolean" if left == right == "number" else None
        if operator in ("+", "-", "*", "div", "mod"):
            return "number" if left == right == "number" else None
        return None
    if kind == "call":
        name, arguments = tree[1], tree[2]
        if name in ("true", "false") and not arguments:
            return "boolean"
        if name == "not" and len(arguments) == 1:
            return "boolean" if _case_condition_type(arguments[0], properties, dot) == "boolean" else None
        if name == "selected" and len(arguments) == 2:
            subject = _case_condition_type(arguments[0], properties, dot)
            value = _case_condition_type(arguments[1], properties, dot)
            return "boolean" if subject in ("choices", "text") and value == "text" else None
        # A text holding both quote characters is printed as a concatenation of literals.
        if name == "concat" and len(arguments) >= 2:
            parts = [_case_condition_type(argument, properties, dot) for argument in arguments]
            return "text" if all(part == "text" for part in parts) else None
    return None


def _scoped_verdict(app, text, typed):
    """The verdict of a class of expressions Nova reads in the selected case's scope: in it (True) where Core's
    parse refuses the text, which then holds no expression at all (``lib/commcare/reader/expressions/findings.ts::
    parseIssueEntry``, "syntax"); out of it (False) where its structure is one ``typed`` places in the scope; and
    undecided (None) for every other text, including one the records hold no parse or structure of."""
    parsed = app.parsed(text)
    if parsed is None:
        return None
    if "error" in parsed:
        return True
    tree = app.tree(text)
    if tree is None:
        return None
    return False if typed(tree) else None


def _detail_of(use):
    """A use's detail with its kind (``short``, ``long``) and its menu, where the detail is the menu's own case list
    or case detail (``case_details``): (at, detail, kind, module), or Nones."""
    at = _json(use)
    if at is None:
        return None, None, None, None
    detail, module = at.nearest("Detail"), at.nearest(*MODULES)
    pair = (module or {}).get("case_details")
    kind = next(
        (name for name in ("short", "long") if isinstance(pair, dict) and pair.get(name) is detail and detail is not None),
        None,
    )
    return at, detail, kind, module


def direct_host_text_filter(use, manifest):
    """The Case List editor's host text equality, confirmed by its generated worker nodeset."""
    at, detail, kind, module = _detail_of(use)
    if kind != "short" or at.key != "filter" or not isinstance(at.value, str):
        return False
    if (module.get("doc_type") != "Module" or not module.get("case_type")
            or module.get("root_module_id") or module.get("put_in_root") or detail.get("multi_select")):
        return False
    parent = module.get("parent_select") or {}
    if not isinstance(parent, dict) or parent.get("active"):
        return False
    search = module.get("search_config") or {}
    if not isinstance(search, dict) or any(search.get(field) for field in (
        "properties", "default_properties", "auto_launch", "default_search", "inline_search", "case_search_endpoint_id",
        "additional_case_types",
    )):
        return False
    tree = hashtag_tree(at.value)
    if not tree or tree[:2] != ["binary", "="]:
        return False
    left, right = tree[2:]
    if right[0] != "text" or not right[1].strip():
        return False
    if left[0] == "hashtag":
        path = left[1].split("/")
        if len(path) != 2 or path[0] != "#host":
            return False
        field = path[1]
    elif left[0] == "path" and left[4] and left[4][-1][0] == "child":
        field = left[4][-1][1]
        if not searchable_order_key(field) or left != expression_tree(
            f"instance('casedb')/casedb/case[@case_id=current()/index/host]/{field}"
        ):
            return False
    else:
        return False
    return field != "name" and field not in SERVER_ORDER_RECORD_KEYS and searchable_order_key(field)


def inline_search_result_own_text_property(use, manifest):
    """The worker reads a property's returned text, including when sorting by the column."""
    at, _, kind, module = _detail_of(use)
    return (kind == "short" and module.get("doc_type") == "Module"
            and (id(module), kind) not in at.app.advanced_restored_details
            and _own_inline_property(use) and distance_without_coordinates(use, manifest) is False)


def _own_inline_property(use):
    at, detail, kind, module = _detail_of(use)
    if kind != "short" or at.key != "field" or not at.owner.get("useXpathExpression"):
        return False
    if at.owner.get("format", "plain") != "plain" or detail.get("case_tile_template"):
        return False
    search = module.get("search_config")
    if (
        not isinstance(search, dict)
        or search.get("auto_launch") is not True
        or search.get("inline_search") is not True
        or search.get("default_search") is True
        or search.get("case_search_endpoint_id")
        or search.get("instance_name") not in (None, "inline")
        or not (search.get("properties") or search.get("default_properties"))
    ):
        return False
    source = at.value
    if not isinstance(source, str) or not any(
        spelling in source for spelling in ("instance('results:inline')", 'instance("results:inline")')
    ):
        return False
    tree = expression_tree(source)
    if not tree or tree[:2] != ["path", "instance:results:inline"] or not tree[4]:
        return False
    axis, property_name, predicates = tree[4][-1]
    if axis != "child" or predicates or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,254}", property_name):
        return False
    canonical = expression_tree(
        "instance('results:inline')/results/case[not(commcare_is_related_case = true())]"
        f"[@case_id = current()/@case_id]/{property_name}"
    )
    return canonical is not None and _shape(tree) == _shape(canonical)


def _search_column_arms(tree):
    """Return the Results and ordinary values, in that order, when the
    decision separates zero rows from every positive integer row count.
    A test of a particular nonzero count is a different calculation.
    """
    arms = _call_of(tree, "if", 3) or _call_of(tree, "cond", 3)
    if not arms:
        return None
    test, yes, no = arms
    while negation := _call_of(test, "not", 1):
        test, yes, no = negation[0], no, yes
    if test[0] != "binary":
        return None
    _, op, left, right = test
    count = expression_tree("count(current()/../../results)")
    if right == count:
        left, right = right, left
        op = {"<": ">", ">": "<", "<=": ">=", ">=": "<="}.get(op, op)
    if left != count or right[0] != "number":
        return None
    threshold = right[1]
    if op in ("=", "!=") and threshold == 0:
        return (yes, no) if op == "!=" else (no, yes)
    if op in (">", "<=") and 0 <= threshold < 1:
        return (yes, no) if op == ">" else (no, yes)
    if op in (">=", "<") and 0 < threshold <= 1:
        return (yes, no) if op == ">=" else (no, yes)
    return None


def _named_tile_fields(detail):
    """CaseTileHelper._populate_sort_elements_in_detail attaches ordering to the displayed slots,
    then appends undisplayed sort fields. With no sort elements, get_default_sort_elements orders
    by column zero. A positional sort selects a field spelling, then lands on its first occurrence."""
    columns = _columns(detail)
    slots, first = {}, {}
    for column in columns:
        slot = column.get("case_tile_field")
        if isinstance(slot, str) and slot in NAMED_TILE_FIELDS:
            slots[slot] = id(column)
        field = column.get("field")
        if isinstance(field, str):
            first.setdefault(field, id(column))
    if slots.keys() != NAMED_TILE_FIELDS:
        return None
    kept = set(slots.values())
    sorts = _sorts(detail)
    if not sorts:
        kept.add(id(columns[0]))
    for sort in sorts:
        field = sort.get("field")
        if not isinstance(field, str) or not field:
            continue
        position = CALCULATED_SORT_FIELD.match(field)
        if field not in first and position:
            index = int(position.group(1))
            if index >= len(columns):
                return None
            field = columns[index].get("field")
        if isinstance(field, str) and field in first:
            kept.add(first[field])
    return kept


def _tile_sources(app, menu):
    """EntriesHelper.get_detail_persistent_attr and get_detail_inline_attr. A borrowed tile can
    expand the selecting menu's own Details if its source has no long screen."""
    short = (menu.get("case_details") or {}).get("short") or {}
    source = short.get("persistent_case_tile_from_module")
    other = app.modules_by_id.get(source) if isinstance(source, str) else None
    pair = (other or {}).get("case_details") or {}
    external = other if (pair.get("short") or {}).get("case_tile_template") else None
    if short.get("pull_down_tile"):
        if external and (pair.get("long") or {}).get("columns"):
            return external, external
        # The Case List editor keeps persistence on beside an external pull-down.
        if short.get("case_tile_template") and (short.get("persist_tile_on_forms") or external):
            return external, menu
    return external, None


def _advanced_restored_details(app):
    """EntriesHelper.get_datum_meta_assertions_advanced selects the named list, otherwise the form's menu
    for its own type or the first matching menu. Another load under this choice suppresses confirmation,
    unless an open refers to it last (AdvancedFormActions._action_meta). An expansion replaces confirmation.
    Read the actual choices once, not the instance declarations added by the XPath of a column itself.
    """
    by_type = {}
    for menu in app.modules:
        by_type.setdefault(menu.get("case_type"), menu)
    opened = set()

    def choice(menu, confirms):
        if not menu:
            return
        opened.add((id(menu), "short"))
        external, expanded = _tile_sources(app, menu)
        if external:
            opened.add((id(external), "short"))
        if expanded:
            opened.add((id(expanded), "long"))
        elif confirms:
            opened.add((id(menu), "long"))

    for menu in app.modules:
        if menu.get("doc_type") != "AdvancedModule":
            continue
        if (menu.get("case_list") or {}).get("show"):
            choice(menu, True)
        for form in _forms(menu):
            loads, opens = _advanced_lists(form)
            parents = {(load.get("case_index") or {}).get("tag") for load in loads}
            parents.difference_update(index.get("tag") for action in opens for index in _indices(action, ()))
            for load in loads:
                if (load.get("auto_select") or {}).get("mode") or _from_fixture(load):
                    continue
                named, case = load.get("details_module"), load.get("case_type")
                target = app.modules_by_id.get(named) if named else (
                    menu if case == menu.get("case_type") else by_type.get(case)
                )
                choice(target, not load.get("case_tag") or load["case_tag"] not in parents)
    return opened


def _exact_search_integer(node):
    """Only use numbers for which Core's double and this integer agree exactly."""
    if node[0] == "number" and abs(node[1]) < 2**53 and float(node[1]).is_integer():
        return int(node[1])
    if node[0] == "negative":
        value = _exact_search_integer(node[1])
        return None if value is None else -value
    if args := _call_of(node, "abs", 1):
        value = _exact_search_integer(args[0])
        return None if value is None else abs(value)
    return None


def _fixed_search_test(tree, *, on_case=False):
    """Decide witnessed tests. A menu action has no current result row."""
    def required_text(node):
        return on_case and (_bare_read(node, "child") == "case_name"
                            or _bare_read(node, "attribute") in {"case_id", "owner_id", "status", "case_type"})

    if _call_of(tree, "true", 0) is not None:
        return True
    if _call_of(tree, "false", 0) is not None:
        return False
    if negated := _call_of(tree, "not", 1):
        value = _fixed_search_test(negated[0], on_case=on_case)
        return None if value is None else not value
    for name, check in (("starts-with", str.startswith), ("ends-with", str.endswith), ("contains", str.__contains__)):
        args = _call_of(tree, name, 2)
        if args and all(arg[0] == "text" for arg in args):
            return check(args[0][1], args[1][1])
        if args and required_text(args[0]):
            if args[0] == args[1] or (name != "starts-with" and args[1] == ["text", ""]):
                return True
            parts = args[1]
            if (parts[:2] == ["call", "concat"] and len(parts[2]) >= 2
                    and all(part == ["text", ""] for part in parts[2])):
                return True
    if tree and tree[0] == "binary" and tree[1] in ("=", "!="):
        if required_text(tree[2]) and tree[2] == tree[3]:
            return tree[1] == "="
        left, right = map(_exact_search_integer, tree[2:])
        if left is not None and right is not None:
            return (left == right) == (tree[1] == "=")
    return None


def _search_action_visible(module):
    """Core filters irrelevant actions before checking auto_launch. An inline query needs no action."""
    if _inline_search(module):
        return True
    if module.get("put_in_root"):
        return False
    condition = (module.get("search_config") or {}).get("search_button_display_condition")
    if condition is None or (isinstance(condition, str) and not condition.strip()):
        return True
    return _fixed_search_test(expression_tree(condition)) if isinstance(condition, str) else None


def _standalone_result_detail_branch(use):
    """One long-only, plain column with the exact standalone Results guard."""
    at, detail, kind, module = _detail_of(use)
    if kind != "long" or at.key != "field" or not at.owner.get("useXpathExpression"):
        return None
    if at.owner.get("format", "plain") != "plain" or detail.get("tabs") or module.get("detail_tile"):
        return None
    search = module.get("search_config")
    if (
        (at.nearest("Application") or {}).get("cloudcare_enabled") is not True
        or not isinstance(search, dict)
        or search.get("auto_launch") is not True
        or search.get("inline_search") is True
        or search.get("case_search_endpoint_id")
    ):
        return None
    tree = expression_tree(at.value) if isinstance(at.value, str) else None
    outer = _call_of(tree, "if", 3) or _call_of(tree, "cond", 3)
    if outer is None or outer[0] != expression_tree("count(current()/../../results) > 0"):
        return None
    return outer, search


def _standalone_result_detail_prompt(use):
    branch = _standalone_result_detail_branch(use)
    if branch is None:
        return None
    outer, search = branch
    concat = _call_of(outer[1], "concat", 3)
    if concat is None or not all(isinstance(leaf, list) and leaf[0] == "text"
                                 for leaf in (concat[0], concat[2], outer[2])):
        return None
    optional = _call_of(concat[1], "if", 3)
    if optional is None:
        return None
    scalar = _call_of(optional[1], "string", 1)
    path = scalar[0] if scalar else None
    if (
        not isinstance(path, list)
        or path[:2] != ["path", "instance:search-input:results"]
        or len(path[3]) != 2
        or path[3][0] != ["text", "search-input:results"]
    ):
        return None
    # The observation carries an instance() argument before its step predicates.
    predicate = path[3][1]
    if predicate[:2] != ["binary", "="] or predicate[3][:1] != ["text"]:
        return None
    prompt_name = predicate[3][1]
    if "'" in prompt_name:
        return None
    exact = f"instance('search-input:results')/input/field[@name = '{prompt_name}']"
    expected = expression_tree(f"if(count({exact}) > 0, string({exact}), '')")
    if _shape(concat[1]) != _shape(expected):
        return None
    return prompt_name, search


def _standalone_prompt_class(use):
    source = _standalone_result_detail_prompt(use)
    if source is None:
        return None
    name, search = source
    prompts = [prompt for prompt in search.get("properties", ())
               if isinstance(prompt, dict) and prompt.get("name") == name]
    if not prompts:
        return "unbound"
    return "offered" if len(prompts) == 1 and _result_prompt_exports_answer(prompts[0]) else None


def _standalone_prompt_available(use):
    at, _, _, menu = _detail_of(use)
    return _search_action_visible(menu) is True and id(menu) not in at.app.expanded_without_search


def standalone_result_detail_text(use, manifest):
    return _standalone_prompt_class(use) == "offered" and _standalone_prompt_available(use)


def _result_prompt_exports_answer(prompt):
    """The widget's request value can populate the Results input instance."""
    widget, appearance = prompt.get("input_"), prompt.get("appearance")
    if prompt.get("hidden") and prompt.get("exclude") and not appearance and widget in (None, ""):
        return False
    return (
        not appearance and widget in (None, "", "text", "date", "daterange", "select1", "select", "checkbox", "address")
        or appearance == "address" and widget in (None, "", "address", "date", "daterange", "checkbox")
        or appearance == "barcode_scan" and widget in (None, "", "text")
    )


def _lexical_results_instance(text):
    tokens = xpath_spans(text) or ()
    for index, (token, start) in enumerate(tokens[:-3]):
        tail = tokens[index + 1:index + 4]
        if token.text != "instance" or tuple(item.kind for item, _ in tail) != ("LPAREN", "STR", "RPAREN"):
            continue
        if "search-input:results" in scanned_instance_names(text[start:tail[-1][1] + 1]):
            return True
    return False


def _result_list_affix(parts):
    """Canonical consecutive literal pieces around a wrapped Search value."""
    if not parts:
        return True
    if any(not isinstance(part, list) or part[0] != "text" for part in parts):
        return False
    text = "".join(part[1] for part in parts)
    if not text:
        return False
    head = re.compile(r"""instance\(\s*['"]""")
    cuts = {match.start() + len("instance") for match in head.finditer(text)}
    if head.search(html.unescape(text)):
        cuts.update(i + 1 for i, value in enumerate(text) if value == "&")
    edges = [0, *sorted(cuts), len(text)]
    return [part[1] for part in parts] == [text[left:right] for left, right in zip(edges, edges[1:])]


def _standalone_result_list_text(use, *, web_apps):
    at, detail, kind, module = _detail_of(use)
    if kind != "short" or at.key != "field" or not at.owner.get("useXpathExpression"):
        return False
    search = module.get("search_config")
    if (
        (at.nearest("Application") or {}).get("cloudcare_enabled") is not web_apps
        or not isinstance(search, dict)
        or search.get("auto_launch") is not True
        or (not web_apps and search.get("default_search") is True)
        or search.get("inline_search") is True
        or search.get("case_search_endpoint_id")
        or at.owner.get("format", "plain") != "plain"
        or detail.get("case_tile_template")
        or detail.get("multi_select")
        or (module.get("case_list") or {}).get("show")
        or not isinstance(at.value, str)
    ):
        return False
    source = expression_tree(at.value)
    declared = _lexical_results_instance(at.value)
    for prompt in search.get("properties", ()):
        name = prompt.get("name") if isinstance(prompt, dict) else None
        if (
            isinstance(name, str) and _search_input_name(name) and "'" not in name
            and _result_prompt_exports_answer(prompt)
        ):
            path = expression_tree(f"instance('search-input:results')/input/field[@name = '{name}']")
            wrapped = ["call", "string", [path]]
            if source == path or (declared and source == wrapped):
                return True
            for length in (2, 3):
                args = _call_of(source, "concat", length)
                if args is not None and args.count(path) == 1 and all(
                    arg == path or (isinstance(arg, list) and arg[0] == "text" and arg[1])
                    for arg in args
                ):
                    if length == 2 or args[1] == path:
                        return True
            if declared and isinstance(source, list) and source[:2] == ["call", "concat"]:
                args = source[2]
                if len(args) >= 2 and args.count(wrapped) == 1:
                    index = args.index(wrapped)
                    if _result_list_affix(args[:index]) and _result_list_affix(args[index + 1:]):
                        return True
    return False


def standalone_result_list_text(use, manifest):
    return (_standalone_result_list_text(use, web_apps=True) and _search_action_visible(_detail_of(use)[3]) is True
            and distance_without_coordinates(use, manifest) is False)


def standalone_result_list_without_web_apps(use, manifest):
    return _standalone_result_list_text(use, web_apps=False)


def standalone_result_detail_fixed_text(use, manifest):
    branch = _standalone_result_detail_branch(use)
    if branch is None:
        return False
    outer, _ = branch
    return all(isinstance(leaf, list) and leaf[0] == "text" for leaf in outer[1:])


def standalone_result_detail_without_prompt(use, manifest):
    return _standalone_prompt_class(use) == "unbound" and _standalone_prompt_available(use)


def _column_property_type(declared):
    """Integer and decimal branches share one numeric interpretation."""
    return "number" if declared in ("int", "decimal") else declared or "text"


def _column_property_name(node):
    """A child of the displayed case, with or without a leading self step."""
    if node[:2] != ["path", "relative"] or node[3] or not node[4]:
        return None
    *prefix, leaf = node[4]
    if prefix in ([], [["self", "node()", 0]]) and _case_text_property_result_step(leaf):
        return leaf[1]
    return None


def _clock_literal(node):
    """A literal's spelling as a time of day (ruleSets.ts::literalShape)."""
    return node[0] == "text" and re.fullmatch(r"\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?", node[1], re.ASCII) is not None


def _column_choice_types(arms, yes, no):
    """Only classify disagreement after accounting for literal branches.

    A blank can stand for a missing value of the other arm's type.
    A date, time or timestamp literal takes that type only beside a matching
    typed value. The same spelling by itself is still a text label.
    """
    types = yes | no
    if None in types:
        return {None}
    # Both kinds of choice agree with text, but not with one another.
    if len(types) == 1 or types in ({"text", "single_select"}, {"text", "multi_select"}):
        return yes
    for branch, sibling in ((arms[1], no), (arms[2], yes)):
        if branch == ["text", ""]:
            return sibling
        if sibling not in ({"date"}, {"datetime"}, {"time"}):
            continue
        if branch[:2] in (["call", "if"], ["call", "cond"]):
            # A sibling can also supply a type to nested literals.
            # Leave that structure undecided rather than infer a mismatch.
            return {None}
        if branch[0] != "text":
            continue
        value = branch[1]
        if sibling == {"time"} and _clock_literal(branch):
            return sibling
        if sibling == {"date"} and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value, re.ASCII):
            return sibling
        if sibling == {"datetime"} and ISO_DATETIME_LITERAL.fullmatch(value):
            # Extra precision has its own device refusal.
            return {None} if re.search(r"\.\d{4}", value) else sibling
    return types


def _direct_case_child_count(tree):
    """Core expands every direct child here. A comparison of * itself
    would unpack several nodes as one scalar and cannot use this proof.
    """
    args = _call_of(tree, "count", 1)
    return args is not None and _bare_read(args[0], "child") == "*"


def _scalar_column_conversion(node):
    """Scalar arities in Core. A single min/max path can also consume a collection."""
    if node[0] != "call":
        return False
    _, name, args = node
    if name in ("pow", "atan2"):
        return len(args) == 2
    if name in ("min", "max"):
        return len(args) > 1 or (len(args) == 1 and args[0][0] != "path")
    return len(args) == 1 and name in {
        "abs", "acos", "asin", "atan", "ceiling", "cos", "double", "exp", "floor",
        "int", "log", "log10", "number", "round", "sin", "sqrt", "string-length", "tan",
    }


def case_row_alternatives(use):
    """Classify calculations over the row from their HQ expressions.

    In a detail template Core prints the selected object. In a nodeset
    predicate Core tests that object directly. Arithmetic converts the
    selected operand to a number. Leave unrecognized operands undecided.
    """
    at, detail, kind, module = _detail_of(use)
    # Only a fully recognized column on a route that lacks its query is a
    # placement refusal. An unknown formula is not evidence of that stop.
    if (kind and at.key == "field" and module.get("search_config") and isinstance(at.value, str)
            and "instance" in at.value):
        placement = _search_calculation_placement(use)
        if placement is False:
            return "search-calculation-without-query"
        if placement is True and detail.get("case_tile_template") == "custom":
            return _displayed_calculation(use)
    if kind != "short" or not module.get("case_type") or not isinstance(at.value, str):
        return None
    is_filter = at.key == "filter" and at.owner is detail
    if not is_filter and not (
        at.key == "field" and at.owner.get("doc_type") == "DetailColumn"
        and at.owner.get("useXpathExpression") is True and at.owner.get("format") == "plain"
    ):
        return None
    tree = expression_tree(at.value)
    if not tree:
        return None

    if isinstance(module.get("search_config") or {}, dict):
        # HQ's CaseDBXMLGenerator can omit whole containers that a restored
        # case always has. An empty default CaseSearch offers no such route.
        if not is_filter and _direct_case_child_count(tree):
            return "calculated-outside-value-expression" if _offers_search(module) else _displayed_calculation(use)
        if (is_filter and tree[0] == "binary" and tree[1] in ("=", "!=", ">", ">=", "<", "<=")
                and tree[3][0] == "number"):
            if _direct_case_child_count(tree[2]):
                return "outside-predicate" if _offers_search(module) else "lifts-into-predicate"
            # EvaluationContext supplies an ordinal for the predicate's
            # case. XPathPositionFunc with an argument instead requires
            # that child's first reference, absent on an unset property.
            if not _offers_search(module):
                if _call_of(tree[2], "position", 0) is not None:
                    return "lifts-into-predicate"
                child = _call_of(tree[2], "position", 1)
                if child and _column_property_name(child[0]) not in (None, "case_name", "userid"):
                    return "outside-predicate"

        # XPathSleepFunc always calls Thread.sleep before returning its
        # second argument. A calculated cell cannot discard that delay.
        # A device predicate already has its own per-case wait semantics.
        wait = _call_of(tree, "sleep", 2)
        if (wait and wait[0][0] == "number" and type(wait[0][1]) is int and 1 <= wait[0][1] <= 2_147_483_647
                and not _offers_search(module)):
            if is_filter and wait[1] in (["call", "true", []], ["call", "false", []]):
                return "lifts-into-predicate"
            if not is_filter and _column_property_name(wait[1]):
                return "calculated-outside-value-expression"

    types, mixed_positions = _case_row_types(tree, _case_properties(use), is_filter)
    if None in types or not mixed_positions:
        return None
    if "operand" in mixed_positions:
        return None if is_filter else "calculated-outside-value-expression"
    return "lifts-into-predicate" if is_filter else _displayed_calculation(use)


def _displayed_calculation(use):
    # A field Core can print is not necessarily usable as a point. Leave
    # an unresolved distance order undecided even when display is proven.
    if distance_without_coordinates(use, None) is False:
        return "calculated-lifting-into-value-expression"
    return None


def _case_row_types(tree, properties, is_filter):
    # XPathArithExpr, XPathConcatFunc and XPathStringFunc convert the
    # selected object, including when a guard tests the converted result.
    mixed_positions = set()

    def alternatives(node, displayed):
        if node[0] in ("number", "text"):
            return {node[0]}
        if name := _column_property_name(node):
            # A displayed alternative does not infer its neighbour's type.
            # In an operand the other branch can supply a missing type, so
            # the absence of a catalog entry cannot establish a mismatch.
            if not displayed and name != "case_name" and not properties.get(name):
                return {None}
            return {_column_property_type(properties.get(name))}
        if (node[:2] in (["binary", "="], ["binary", "!="]) and node[3][0] == "text"
                and alternatives(node[2], False) in ({"text"}, {"single_select"})):
            return {"boolean"}
        if not is_filter and node[0] == "binary" and node[1] in {"+", "-", "*", "div", "mod"}:
            if all(None not in alternatives(arg, True) for arg in node[2:]):
                return {"number"}
        if not is_filter and (node[0] == "negative" or _scalar_column_conversion(node)):
            args = [node[1]] if node[0] == "negative" else node[2]
            if all(None not in alternatives(arg, True) for arg in args):
                return {"number"}
        if not is_filter and (_call_of(node, "string", 1)
                              or (node[:2] == ["call", "concat"] and len(node[2]) >= 2)):
            if all(None not in alternatives(arg, True) for arg in node[2]):
                return {"text"}
        arms = _call_of(node, "if", 3) or _call_of(node, "cond", 3)
        if arms and alternatives(arms[0], False) == {"boolean"}:
            values = _column_choice_types(arms, alternatives(arms[1], displayed), alternatives(arms[2], displayed))
            if len(values) > 1:
                mixed_positions.add("display" if displayed else "operand")
            return values
        return {None}

    return alternatives(tree, True), mixed_positions


def outside_row_predicate(use, manifest):
    at = _json(use)
    return (at is not None and isinstance(at.value, str) and ("*" in at.value or "position" in at.value)
            and case_row_alternatives(use) == "outside-predicate")


def outside_calculated_row(use, manifest):
    at = _json(use)
    return (at is not None and at.owner.get("useXpathExpression") is True and isinstance(at.value, str)
            and case_row_alternatives(use) == "calculated-outside-value-expression")


def search_result_calculation(use, manifest):
    """A custom tile uses an ordinary expression. A named tile's saved Search formula has its
    own field claim even when editing will keep its answer in the ordinary calculation."""
    return (_search_calculation_placement(use) is True
            and _detail_of(use)[1].get("case_tile_template") != "custom"
            and distance_without_coordinates(use, manifest) is False)


def _reads_search_response(node, instances):
    """Reachable read of returned cases or submitted answers, or None for an undecided guard."""
    def any_read(children):
        found = False
        for child in children:
            value = _reads_search_response(child, instances)
            if value is True:
                return True
            if value is None:
                found = None
        return found

    def varies_by_case(test):
        return (test[:2] in (["binary", "="], ["binary", "!="])
                and _bare_read(test[2], "child") == "case_name" and test[3][0] == "text")

    if node[0] == "path":
        if node[1] in instances:
            return True
        return False if any_read(node[3]) is False else None
    if node[0] == "negative":
        return _reads_search_response(node[1], instances)
    if node[0] == "binary":
        _, op, left, right = node
        if op not in ("and", "or"):
            return any_read((left, right))
        first = _reads_search_response(left, instances)
        if first is not False:
            return first
        test = _fixed_search_test(left, on_case=True)
        if test == (op == "or"):
            return False
        second = _reads_search_response(right, instances)
        return second if test is not None or varies_by_case(left) or second is False else None
    if node[0] == "call":
        args = node[2]
        if node[1] in ("if", "cond") and len(args) == 3:
            first = _reads_search_response(args[0], instances)
            if first is not False:
                return first
            test = _fixed_search_test(args[0], on_case=True)
            if test is not None:
                return _reads_search_response(args[1] if test else args[2], instances)
            choices = any_read(args[1:])
            return choices if varies_by_case(args[0]) or choices is False else None
        return any_read(args)
    return False


@dataclass(frozen=True)
class _ReturnedCasePath:
    single: bool
    property_type: str | None = None  # None for case nodes themselves.


def _returned_case_path(node, case_types):
    """Classify paths through the standalone query's case fixture.

    Core contextualizes an unfiltered case step to the displayed row.
    A predicate opens the collection, even true(). Only an ID match or
    a final ordinal narrows it back to at most one property value.
    """
    if node[:2] != ["path", "instance:results"]:
        return None
    predicates, steps = node[3:]
    if (len(steps) not in (2, 3) or steps[0] != ["child", "results", 0]
            or steps[1] != ["child", "case", len(predicates) - 1] or predicates[:1] != [["text", "results"]]):
        return None
    single = len(predicates) == 1
    for index, predicate in enumerate(predicates[1:], 1):
        if predicate[0] == "number":
            position = _exact_search_integer(predicate)
            if index != len(predicates) - 1 or position is None or not 1 <= position <= 2_147_483_647:
                return None
            single = True
            continue
        if _call_of(predicate, "true", 0) is not None:
            continue
        if predicate[:2] not in (["binary", "="], ["binary", "!="]):
            return None
        _, op, left, right = predicate
        attribute = _bare_read(left, "attribute")
        if attribute == "status" and right in (["text", "open"], ["text", "closed"]):
            continue
        if attribute != "case_id":
            return None
        if right[0] == "text" or right == expression_tree("current()/@case_id"):
            single = single or op == "="
        elif _bare_read(right, "attribute") != "case_id":
            return None
    if len(steps) == 2:
        return _ReturnedCasePath(single)
    if not _case_text_property_result_step(steps[2]):
        return None
    # This untyped fixture can include supporting cases. Only case_name
    # here is common to every row. Other children need one catalog owner
    # and a value that reaches both the index and the returned fixture.
    name = steps[2][1]
    if name == "case_name":
        return _ReturnedCasePath(single, "text")
    if name in SERVER_SEARCH_DEVICE_ONLY_KEYS or name in RESERVED_CASE_PROPERTIES:
        return None
    declarations = [fields[name] for fields in (case_types or {}).values() if name in fields]
    if len(declarations) != 1:
        return None
    return _ReturnedCasePath(single, _column_property_type(declarations[0]))


def search_calculation_without_query(use, manifest):
    """A complete column and an independently recognized route without the instance it consumes."""
    at = _json(use)
    return (at is not None and isinstance(at.value, str) and "instance" in at.value
            and _search_calculation_placement(use) is False)


def _search_calculation_placement(use):
    """True for a supported calculation, False for a proven placement refusal, None otherwise.
    The separate text templates have their own positive rows and share only the placement refusal.
    """
    at, detail, kind, module = _detail_of(use)
    if kind is None or at.key != "field" or not isinstance(at.value, str):
        return None
    search = module.get("search_config")
    # HQ validates the entire case detail before any roster branch can run (validate_detail_columns).
    if (not isinstance(search, dict) or search.get("auto_launch") is not True or search.get("case_search_endpoint_id")
            or (at.nearest("Application") or {}).get("cloudcare_enabled") is not True
            or at.owner.get("format", "plain") not in {"plain", "markdown"} or not at.owner.get("useXpathExpression")):
        return None
    visible = _search_action_visible(module)
    expanded_without_search = kind == "long" and id(module) in at.app.expanded_without_search
    if (id(module), kind) in at.app.advanced_restored_details and _own_inline_property(use):
        return False
    if _standalone_prompt_class(use) or _standalone_result_list_text(use, web_apps=True):
        # Missing actions and expansions without the original query both leave the field without its answer.
        return False if visible is False or expanded_without_search else None
    if standalone_result_detail_fixed_text(use, None):
        return None
    tree = expression_tree(at.value)
    if tree is None:
        return None
    instance = "search-input:results"
    inline = search.get("inline_search") is True
    tile = inline and kind == "short" and detail.get("case_tile_template") in ("icon_text_grid", "custom")
    if ((detail.get("case_tile_template") and not tile) or id(at.owner) in at.app.records_tab_columns
            or ((inline or kind == "short") and any(tab.get("has_nodeset") for tab in _tabs(detail)))):
        return None
    if inline:
        # CaseSearch.get_instance_name supplies the query datum for both physical details.
        name = search.get("instance_name") or "inline"
        if not _inline_search(module) or not isinstance(name, str) or not re.fullmatch(r"[A-Za-z]\w*", name):
            return None
        instance += f":{name}"
    rows = f"instance('{instance}')/input/field"
    rows_present = expression_tree(f"count({rows}) > 0")
    offered = {}
    for prompt in search.get("properties", ()):
        name = prompt.get("name") if isinstance(prompt, dict) else None
        if not isinstance(name, str) or not _search_input_name(name):
            continue
        offered.setdefault(name, []).append(prompt)
    paths = [expression_tree(f"{rows}[@name = '{name}']")
             for name, prompts in offered.items() if len(prompts) == 1 and not prompts[0].get("is_group") and (
                 _result_prompt_exports_answer(prompts[0]) or
                 (prompts[0].get("hidden") and not prompts[0].get("appearance")
                  and prompts[0].get("input_") in (None, "")))]

    instances = {f"instance:{instance}"}
    if not inline and _offers_search(module):
        instances.add("instance:results")

    properties = _case_properties(use)

    def value_type(node, *, submitted, displayed=True, on_case=True, arithmetic=False):
        def operand(child, *, printed=False, numeric=False):
            return value_type(child, submitted=submitted, displayed=printed or numeric, on_case=on_case,
                              arithmetic=arithmetic or numeric)

        def returned(path):
            if submitted and "instance:results" in instances:
                return _returned_case_path(path, at.app.case_types)
            return None

        kind, *parts = node
        if kind in ("text", "number"):
            return kind
        # Arithmetic and explicit text conversion consume the selected
        # scalar even within a guard. A bare guard stays typed.
        if kind == "negative":
            return "number" if operand(parts[0], numeric=True) else None
        if kind == "binary":
            op, left, right = parts
            if op in {"+", "-", "*", "div", "mod"}:
                return "number" if operand(left, numeric=True) and operand(right, numeric=True) else None
            # A value with a known type need not be a condition. In
            # particular, selecting a time does not test that time.
            if op in {"and", "or"}:
                return "boolean" if operand(left) == operand(right) == "boolean" else None
            if op in {"=", "!=", "<", ">", "<=", ">="}:
                first, second = operand(left), operand(right)
                if not first or not second:
                    return None
                if "time" in (first, second):
                    # A time can be checked for equality, never ordered.
                    if op not in {"=", "!="}:
                        return None
                    if first != second:
                        clock, other = (left, right) if first == "time" else (right, left)
                        # A direct path can type a blank at binding. A
                        # choice can acquire its time type later, after
                        # the reader has left a compared blank as text.
                        if not _clock_literal(other) and not (clock[0] == "path" and other == ["text", ""]):
                            return None
                return "boolean"
            return None
        if kind == "call":
            name, args = parts
            if _scalar_column_conversion(node) and all(operand(arg, numeric=True) for arg in args):
                return "number"
            if name == "abs":
                return "number" if _exact_search_integer(node) is not None else None
            if name in ("starts-with", "ends-with", "contains"):
                return "boolean" if _fixed_search_test(node, on_case=True) is not None else None
            # A guard still reads the submitted query. It cannot supply an answer on the ordinary case route.
            if name == "if" and len(args) == 3 and args[0] == rows_present:
                return "text" if submitted and args[1] in paths and args[2] == ["text", ""] else None
            # The saved "when input present" condition has a specific
            # fallback. An ordinary count remains numeric in a column.
            if name == "if" and len(args) == 3 and args[2] == ["call", "true", []]:
                counted = _call_of(args[0], "count", 1)
                if counted and counted[0] in paths:
                    return "boolean" if submitted and operand(args[1]) == "boolean" else None
            # Core's XPathCountFunc requires a nodeset. Only a path supplies one here, and
            # the inline presence check counts the named answer itself.
            if name == "count" and len(args) == 1 and args[0][0] == "path":
                if returned(args[0]) or ((not inline or args[0] in paths) and operand(args[0])):
                    return "number"
            if ((name in ("sum", "min", "max") and len(args) == 1)
                    or (name == "join" and len(args) == 2 and args[0][0] == "text")):
                projection = returned(args[-1])
                if projection and projection.property_type is not None:
                    return "text" if name == "join" else "number"
            if (name in ("true", "false") and not args) or (
                name == "not" and len(args) == 1 and operand(args[0]) == "boolean"
            ):
                return "boolean"
            if name in ("if", "cond") and len(args) == 3 and operand(args[0]) == "boolean":
                yes, no = (operand(arg, printed=displayed) for arg in args[1:])
                values = _column_choice_types(args, {yes}, {no})
                if len(values) == 1:
                    return next(iter(values))
                return "mixed" if displayed else None
            if (name == "concat" and len(args) >= 2) or (name == "string" and len(args) == 1):
                if all(operand(arg, printed=True) for arg in args):
                    return "text"
            return None
        if kind != "path":
            return None
        root, _, predicates, steps = parts
        if root == f"instance:{instance}":
            return "text" if submitted and node in paths else None
        if root == "instance:results":
            projection = returned(node)
            return projection.property_type if projection and projection.single else None
        if on_case and (name := _column_property_name(node)):
            if arithmetic and name != "case_name" and not properties.get(name):
                return None
            return _column_property_type(properties.get(name))
        if root not in {"relative", "instance:casedb"}:
            return None
        if root == "instance:casedb" and [step[:2] for step in steps[:2]] != [["child", "casedb"], ["child", "case"]]:
            return None
        # A nested query's candidate does not inherit the displayed case's catalog.
        if all(step[0] in {"self", "child", "attribute"} for step in steps) and all(
            value_type(predicate, submitted=submitted, displayed=False, on_case=False) for predicate in predicates
        ):
            return "text"
        return None

    guarded = _search_column_arms(tree)
    if guarded:
        if tile:
            return None
        # EvaluationContext.expandReference starts at the current root and matches
        # its depth, including for a local case. The first arm runs on both lists.
        # The saved ordinary calculation may retain the inline owner's
        # prompt. Only the first arm is evaluated on the displayed row.
        result, ordinary = guarded
        if not value_type(result, submitted=True) or not value_type(ordinary, submitted=inline):
            return None
        tree = result
    elif not any(path[1] in instances for path in _paths(tree)) or not value_type(tree, submitted=True):
        return None
    elif not inline and (module.get("case_list") or {}).get("show"):
        return None
    # HQ sorts by the calculated field itself. A sorted field still
    # needs the query wherever either screen evaluates the formula.
    available = (id(module), kind) not in at.app.advanced_restored_details if inline else visible
    if tile and detail.get("case_tile_template") == "icon_text_grid":
        kept = at.app.named_tile_fields.get(id(detail))
        if kept is None:
            return None
        if id(at.owner) not in kept:
            return True
    if tile and id(module) in at.app.borrowed_tiles:
        available = False
    if expanded_without_search:
        available = False
    if available is True:
        return available
    reads = _reads_search_response(tree, instances)
    if reads is False:
        return True
    return available if reads is True else None


def _short_lookup(use):
    _, detail, kind, _ = _detail_of(use)
    if kind != "short" or detail.get("lookup_enabled") is not True:
        return None
    return detail if detail.get("case_tile_template") != "icon_text_grid" else None


def _missing_lookup_arguments(detail):
    return any(
        not isinstance(detail.get(key), list) or not detail[key] for key in ("lookup_extras", "lookup_responses")
    )


def null_in_case_columns(use, manifest):
    at = _json(use)
    if at is None or at.key != "columns" or not isinstance(at.value, list):
        return None
    return any(value is None for value in at.value)


def lookup_without_arguments(use, manifest):
    """HQ's Case List editor requires a row in both argument lists for an active lookup."""
    detail = _short_lookup(use)
    return detail is not None and _missing_lookup_arguments(detail)


def lookup_on_long_detail(use, manifest):
    """HQ's Case List editor can only save an active lookup on the short detail."""
    _, detail, kind, _ = _detail_of(use)
    return kind == "long" and detail.get("lookup_enabled") is True


def _literal_lookup_text(tree):
    if tree is None:
        return False
    if tree[0] == "text":
        return True
    return tree[:2] == ["call", "concat"] and all(_literal_lookup_text(argument) for argument in tree[2])


_LOOKUP_WORKER_FIELDS = {"username", "userid"}
# SessionInstanceBuilder.addMetadata. A calculation can already use these fields, but
# a new session binding may only supply the worker name and ID.
_LOOKUP_CONTEXT_FIELDS = _LOOKUP_WORKER_FIELDS | {"deviceid", "appversion", "drift", "window_width", "applanguage"}


def _lookup_context_field(tree):
    if (tree and tree[:2] == ["path", "instance:commcaresession"]
            and tree[3] == [["text", "commcaresession"]]
            and len(tree[4]) == 3 and tree[4][:2] == [["child", "session", 0], ["child", "context", 0]]):
        axis, name, predicates = tree[4][-1]
        if axis == "child" and not predicates and name in _LOOKUP_CONTEXT_FIELDS:
            return name
    return None


def _supported_lookup_value(text):
    tree = expression_tree(text)
    return _literal_lookup_text(tree) or _lookup_context_field(tree) in _LOOKUP_WORKER_FIELDS


def _evaluated_lookup_arguments(use, extras):
    """CalloutParser replaces earlier rows by exact key. In EntitySelectActivity's
    legacy mode Callout.evaluate only evaluates with a final unquoted yes."""
    values = {
        row["key"]: row["value"]
        for row in extras
        if isinstance(row, dict) and isinstance(row.get("key"), str)
        and isinstance(row.get("value"), str)
    }
    control = values.pop("force_xpath_parsing", None)
    return () if use.at.legacy_lookup and control != "yes" else values.values()


_LOOKUP_COMPARISONS = {"=", "!=", "<", "<=", ">", ">="}


# The surface records the argument counts Core actually parses, through
# twelve. Only these variadic functions can go past the end of that probe
# (ASTNodeFunctionCall and the individual functions' validateArgCount).
_LOOKUP_VARIADIC = {
    "checklist", "coalesce", "concat", "depend", "join", "join-chunked", "max", "min",
}


def _lookup_call_arity(manifest, name, count):
    item = manifest.items.get(f"jr-fn:{name}")
    if not item:
        return False
    if count <= 12:
        return count in item["acceptedArgCounts"]
    return (name in _LOOKUP_VARIADIC or (name == "cond" and count % 2 == 1)
            or (name == "weighted-checklist" and count % 2 == 0))


def _checked_global_lookup_argument(tree, manifest):
    """Check the callout's preselection scope separately from expression typing.

    A valid Core call never grants an argument access to a case or to a new
    instance. Check every operand, even those a lazy function may skip.
    """
    if not tree:
        return False
    kind = tree[0]
    if kind in ("text", "number") or _lookup_context_field(tree) is not None:
        return True
    if kind == "negative":
        return _checked_global_lookup_argument(tree[1], manifest)
    if kind == "binary":
        return (tree[1] in _LOOKUP_COMPARISONS or tree[1] in {"+", "-", "*", "div", "mod", "and", "or"}) and all(
            _checked_global_lookup_argument(value, manifest) for value in tree[2:]
        )
    if kind != "call":
        return False
    _, name, args = tree
    if not _lookup_call_arity(manifest, name, len(args)):
        return False
    if name in {"count", "sum", "position"}:
        # These need a node-set. No current row supplies a position here.
        return len(args) == 1 and _lookup_context_field(args[0]) is not None
    return all(_checked_global_lookup_argument(arg, manifest) for arg in args)


def _recognized_lookup_argument(value, manifest):
    parsed = expression_tree(value)
    # Core's Callout.evaluate omits an extra when XPath parsing rejects its saved text.
    # Require both grammars to reject it before treating it as a retained protocol value.
    if parsed is None:
        return core_xpath_tree(value) is None
    if _literal_lookup_text(parsed):
        return True
    # Even a dormant branch has to bind. Whether the opener supplies that
    # binding depends on all effective extras, independently of this grammar.
    return _checked_global_lookup_argument(parsed, manifest)


def lookup_with_nonliteral_arguments(use, manifest):
    """Unrecognized active arguments, independently checked with HQ's parser."""
    detail = _short_lookup(use)
    if detail is None or _missing_lookup_arguments(detail) or _bare_relative_lookup_extra(use, detail):
        return False
    values = _evaluated_lookup_arguments(use, detail["lookup_extras"])
    return any(not _recognized_lookup_argument(value, manifest) for value in values)


def lookup_session_conflict(use, manifest):
    """A supported argument can still lack a usable binding in the observed build.

    This is a property of the opener, outside the value-only HELD-NEW argument classifier.
    """
    at = _json(use)
    if at is None or at.app is None:
        return False
    detail = _short_lookup(use)
    if detail is None or _missing_lookup_arguments(detail):
        return False
    values = _evaluated_lookup_arguments(use, detail["lookup_extras"])
    return _lookup_worker_session(use, manifest, values) == "conflict"


def _bare_relative_lookup_extra(use, detail):
    if not isinstance(detail.get("lookup_action"), str) or not isinstance(detail.get("lookup_name"), str):
        return False
    for value in _evaluated_lookup_arguments(use, detail["lookup_extras"]):
        tree = expression_tree(value)
        if tree and tree[:2] == ["path", "relative"] and not tree[3]:
            steps = tree[4]
            if (
                1 <= len(steps) <= 2
                and all(axis == "child" and predicates == 0 and not name.endswith("*")
                        for axis, name, predicates in steps)
                and value.strip() == "/".join(name for _, name, _ in steps)
            ):
                return True
    return False


def lookup_extra_relative_without_case_context(use, manifest):
    detail = _short_lookup(use)
    return detail is not None and not _missing_lookup_arguments(detail) and _bare_relative_lookup_extra(use, detail)


@dataclass(frozen=True)
class _LookupRead:
    requires_session: bool = False
    other_session_data: bool = False
    truth: bool | None = None
    number: float | None = None


def _lookup_read(tree):
    """Compute session references, mandatory reads and literal truth together.

    XPathBoolExpr, XPathIfFunc and XPathCondFunc short-circuit at runtime.
    Keep the references from skipped operands for binding, and each operand's
    truth for its parent so a chain of tests never revisits its prefixes.
    """
    if not tree:
        return _LookupRead()
    kind = tree[0]
    if kind == "path":
        field = _lookup_context_field(tree)
        return _LookupRead(field is not None, field is not None and field not in _LOOKUP_WORKER_FIELDS)
    if kind == "number":
        return _LookupRead(number=float(tree[1]))
    if kind == "negative":
        operand = _lookup_read(tree[1])
        number = -operand.number if operand.number is not None else None
        return _LookupRead(operand.requires_session, operand.other_session_data, number=number)
    if kind == "binary":
        _, operator, left, right = tree
        lhs, rhs = _lookup_read(left), _lookup_read(right)
        other = lhs.other_session_data or rhs.other_session_data
        required = lhs.requires_session or rhs.requires_session
        truth = None
        if operator in {"and", "or"}:
            reaches_right = lhs.truth is (operator == "and")
            required = lhs.requires_session or (reaches_right and rhs.requires_session)
            truth = rhs.truth if reaches_right else lhs.truth
        elif lhs.number is not None and rhs.number is not None and operator in _LOOKUP_COMPARISONS:
            a, b = lhs.number, rhs.number
            equal = abs(a - b) < 1e-12  # XPathEqExpr
            truth = {"=": equal, "!=": not equal, "<": a < b, "<=": a <= b, ">": a > b, ">=": a >= b}[operator]
        return _LookupRead(required, other, truth)
    if kind != "call":
        return _LookupRead()
    _, name, args = tree
    reads = [_lookup_read(arg) for arg in args]
    truth = None
    if name in {"if", "cond"} and len(args) >= 3 and len(args) % 2 == 1:
        required = reads[-1].requires_session
        for index in range(len(reads) - 3, -1, -2):
            condition, chosen = reads[index:index + 2]
            if condition.truth is True:
                required = chosen.requires_session
            elif condition.truth is None:
                required = chosen.requires_session and required
            required = condition.requires_session or required
    else:
        required = any(arg.requires_session for arg in reads)
        if name in {"true", "false"} and not args:
            truth = name == "true"
        elif name == "not" and len(reads) == 1 and reads[0].truth is not None:
            truth = not reads[0].truth
    return _LookupRead(required, any(arg.other_session_data for arg in reads), truth)


def lookup_extra_reads_unloaded_session(use, manifest):
    """A supported argument reads the session and no observed opener supplies it.

    The missing instance is a distinct held class on both ordinary and custom tile lists.
    An invalid active argument or result still belongs to its own refusal.
    """
    at, detail, kind, _ = _detail_of(use)
    if kind != "short" or at.key != "lookup_extras" or _short_lookup(use) is None or _missing_lookup_arguments(detail):
        return False
    if (_lookup_has_other_unsupported_setting(use, manifest, detail) or _empty_lookup_result_header(detail)
            or lookup_result_mapping_without_expression(use, manifest)):
        return False
    values = _evaluated_lookup_arguments(use, detail["lookup_extras"])
    if not all(_recognized_lookup_argument(value, manifest) for value in values):
        return False
    observed = _lookup_worker_session(use, manifest, values)
    return None if observed is None else observed == "missing"


def _lookup_worker_session(use, manifest, values):
    # A skipped reference alone cannot trigger a new binding. Its expression
    # still needs a declaration, independently of the lookup_extras claim.
    reads = [_lookup_read(expression_tree(value)) for value in values]
    if not any(read.requires_session for read in reads):
        return "unused"
    observed = _observed_lookup_session(use, manifest)
    # Every evaluated argument shares the opener's session. A missing or
    # unverified binding may never expose additional data, even in a sibling
    # expression or a conditional branch the worker might skip.
    if observed != "loaded" and any(read.other_session_data for read in reads):
        return "conflict"
    return observed


def _observed_lookup_session(use, manifest):
    at, _, _, module = _detail_of(use)
    index = next((index for index, candidate in enumerate(at.app.modules) if candidate is module), None)
    if index is None:
        return None
    scope = {f"m{index}_case_short", f"m{index}_search_short"}
    expected = preset_source(manifest, "commcaresession")
    observed = None
    for suite in _app_suites(at.app):
        for declarations in _lookup_session_declarations(suite.root, scope):
            # Count declarations on one route before combining routes. Two alike on one opener
            # are ambiguous. Two different openers may each declare the same session.
            if not declarations:
                observed = observed or "missing"
            elif len(declarations) != 1 or not expected or declarations[0].get("src") != expected:
                return "conflict"
            else:
                observed = "loaded"
    return observed


def _lookup_session_declarations(root, scope):
    """Direct selectors and the common datum prefix that Core asks for on a menu."""
    details = [detail.get("id") for detail in root.findall("detail") if detail.get("id") in scope]
    if not details or len(details) != len(set(details)):
        return
    entries = {}
    for entry in root:
        if entry.tag not in {"entry", "remote-request"}:
            continue
        datums = [node for node in entry.findall("./session/*") if node.tag in {"datum", "instance-datum", "query"}]
        command = _command_id(entry)
        if command:
            entries.setdefault(command, datums)
        if any(datum.get("detail-select") in details for datum in datums):
            yield entry.findall("instance[@id='commcaresession']")

    # Several physical modules may contribute commands to the same menu.
    menus = {}
    for menu in root.findall("menu"):
        if menu.get("id"):
            menus.setdefault(menu.get("id"), []).append(menu)
    for menu_id, parts in menus.items():
        commands = [item.get("id") for menu in parts for item in menu.findall("command")]
        opening = [entries[key] for key in [*commands, menu_id] if key in entries]
        if not opening:
            continue
        for prefix in zip(*opening):
            if not prefix[0].get("id") or len({datum.get("id") for datum in prefix}) != 1:
                break
            if prefix[0].get("detail-select") in details:
                for menu in reversed(parts):
                    declarations = menu.findall("instance[@id='commcaresession']")
                    if declarations:
                        yield declarations
                        break
                break


def _case_id_result_template(template):
    return _case_id_result_path(expression_tree(template) if isinstance(template, str) else None)


def _case_id_result_path(parsed):
    return bool(
        parsed and parsed[:2] == ["path", "relative"] and parsed[3] == []
        and parsed[4] == [["attribute", "case_id", 0]]
    )


def _case_text_property_result_template(template):
    return _case_text_property_result_path(expression_tree(template) if isinstance(template, str) else None)


def _case_text_property_result_path(parsed):
    string = _call_of(parsed, "string", 1)
    concat = _call_of(parsed, "concat", 2)
    if string is not None:
        parsed = string[0]
    elif concat is not None and concat[1] == ["text", ""]:
        parsed = concat[0]
    if not parsed or parsed[:2] != ["path", "relative"] or parsed[3] != [] or len(parsed[4]) != 1:
        return False
    return _case_text_property_result_step(parsed[4][0])


def _case_text_property_result_step(step):
    axis, name, predicates = step
    return (
        axis == "child" and not predicates and re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]*", name) is not None
        and name not in {
            "name", "date-opened", "external-id", "case_id", "date_opened", "last_modified",
            "owner_id", "external_id", "status", "case_type", "category", "state", "index", "attachment",
        }
    )



def _lookup_fixed_result_text(tree):
    if tree[:1] == ["text"]:
        return tree[1]
    if tree[:2] != ["call", "concat"]:
        return None
    parts = [_lookup_fixed_result_text(arg) for arg in tree[2]]
    return "".join(parts) if all(part is not None for part in parts) else None


def _affixed_result_template(template):
    tree = expression_tree(template) if isinstance(template, str) else None
    if not tree or tree[:2] != ["call", "concat"] or len(tree[2]) < 2:
        return False
    args = tree[2]
    literal_parts = [_lookup_fixed_result_text(arg) for arg in args]
    keys = [arg for arg, part in zip(args, literal_parts) if part is None]
    if len(keys) != 1 or not any(literal_parts):
        return False
    return ("id" if _case_id_result_path(keys[0])
            else "property" if _case_text_property_result_path(keys[0]) else False)


def _empty_lookup_result_header(detail):
    return detail.get("lookup_display_results") is True and detail.get("lookup_field_header") in ({}, None)


def lookup_missing_case_id_result_header(use, manifest):
    """An ordinary, enabled Android result field where HQ emits no header text element."""
    detail = _short_lookup(use)
    return (
        detail is not None and _empty_lookup_result_header(detail)
        and not _missing_lookup_arguments(detail) and not _bare_relative_lookup_extra(use, detail)
    )


def _lookup_result_with_header(use):
    detail = _short_lookup(use)
    if (detail is None or detail.get("lookup_display_results") is not True
            or _missing_lookup_arguments(detail)
            or _bare_relative_lookup_extra(use, detail)):
        return None
    headings = detail.get("lookup_field_header")
    if not isinstance(headings, dict) or not any(isinstance(text, str) for text in headings.values()):
        return None
    return detail


def _named_row_lookup_result(use):
    detail = _lookup_result_with_header(use)
    if detail is None:
        return None
    headings = detail["lookup_field_header"]
    if not any(isinstance(text, str) and text.strip() for text in headings.values()):
        return None
    return detail


def _lookup_has_one_record_type(use):
    _, _, _, module = _detail_of(use)
    case_type = module.get("case_type")
    search = module.get("search_config")
    additional = search.get("additional_case_types") if isinstance(search, dict) else []
    return bool(case_type) and (not isinstance(additional, list) or all(name == case_type for name in additional))


def lookup_with_case_property_result(use, manifest):
    """A visible named result column keyed by one direct property on the list's own records."""
    detail = _named_row_lookup_result(use)
    return (detail is not None and _lookup_has_one_record_type(use)
            and _case_text_property_result_template(detail.get("lookup_field_template")))


def lookup_with_affixed_result_key(use, manifest):
    """A named row lookup appends or prepends fixed text to one record key."""
    detail = _named_row_lookup_result(use)
    if detail is None:
        return False
    kind = _affixed_result_template(detail.get("lookup_field_template"))
    return kind == "id" or kind == "property" and _lookup_has_one_record_type(use)


def lookup_with_computed_result_key(use, manifest):
    """A row key built from supported Core string operations and case leaves."""
    result = _lookup_result_with_header(use)
    if result is not None:
        raw = result.get("lookup_field_template")
        if raw in (None, "") or (isinstance(raw, str) and expression_tree(raw) == ["text", ""]):
            return True
    detail = _named_row_lookup_result(use)
    if (detail is None or not _lookup_has_one_record_type(use)
            or lookup_with_case_property_result(use, manifest) or lookup_with_affixed_result_key(use, manifest)):
        return False
    template = detail.get("lookup_field_template")
    if not isinstance(template, str) or _case_id_result_template(template):
        return False

    def read(node):
        if not node:
            return False
        if node[0] == "text":
            return True
        if node[:2] == ["path", "relative"] and node[3] == [] and len(node[4]) == 1:
            axis, name, tests = node[4][0]
            return not tests and ((axis == "child" and bool(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]*", name)))
                                  or (axis == "attribute" and name in {"case_id", "case_type", "owner_id", "status"}))
        if node[0] != "call":
            return False
        _, name, args = node
        return ((name == "concat" and len(args) >= 2)
                or (name in {"substring-before", "substring-after"} and len(args) == 2)
                or (name == "string" and len(args) == 1)) and all(read(arg) for arg in args)

    return read(expression_tree(template))


def lookup_result_mapping_without_expression(use, manifest):
    detail = _lookup_result_with_header(use)
    if detail is None:
        return False
    template = detail.get("lookup_field_template")
    return isinstance(template, str) and re.fullmatch(r"[\t\n\r ]+", template) is not None


def lookup_with_result_column(use, manifest):
    """The active result columns outside the plain-list case-ID carrier."""
    detail = _short_lookup(use)
    if detail is None or detail.get("lookup_display_results") is not True:
        return False
    if (lookup_missing_case_id_result_header(use, manifest) or lookup_with_case_property_result(use, manifest)
            or lookup_with_affixed_result_key(use, manifest) or lookup_with_computed_result_key(use, manifest)
            or lookup_result_mapping_without_expression(use, manifest)):
        return False
    template, headings = detail.get("lookup_field_template"), detail.get("lookup_field_header")
    return bool(
        not _case_id_result_template(template)
        or not isinstance(headings, dict)
        or not any(isinstance(value, str) and value.strip() for value in headings.values())
    )


def _lookup_rows(entries, keys):
    return all(isinstance(entry, dict) and entry.keys() == keys
               and all(isinstance(value, str) for value in entry.values()) for entry in entries)


def _lookup_name(value):
    return isinstance(value, str) and value != "" and value.strip() == value


# The characters JavaScript's ``String.prototype.trim`` removes, which Nova's lookup schema blanks
# (``lib/domain/modules.ts::deviceLookupName``): Python's ``str.strip()`` removes others.
_JS_TRIMMED = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def _lookup_text(value):
    """A lookup's action or name Nova holds: one non-blank text, kept as stored. Android reads both attributes
    untrimmed (``CalloutParser.parse``), draws no name on a case list's lookup
    (``EntitySelectSearchUI.setupActionImage`` draws only its image) and starts an Intent with the action as
    written (``EntitySelectCalloutSetup.buildCalloutIntent``), so a stray space runs as stored."""
    return isinstance(value, str) and value.strip(_JS_TRIMMED) != ""


def _lookup_has_other_unsupported_setting(use, manifest, detail):
    return (
        lookup_with_result_column(use, manifest)
        or (detail.get("lookup_image") is not None and not isinstance(detail["lookup_image"], str))
        or not _lookup_text(detail.get("lookup_action"))
        or not _lookup_text(detail.get("lookup_name"))
        or not _lookup_rows(detail["lookup_responses"], {"key"})
        or any(not row["key"] for row in detail["lookup_responses"])
        or not _lookup_rows(detail["lookup_extras"], {"key", "value"})
    )


def _lookup_has_ordered_protocol_rows(extras):
    controls = [row for row in extras if row["key"] == "force_xpath_parsing"]
    if controls and not (len(controls) == 1 and controls[0] == extras[-1]
                         and controls[0]["value"] == "yes"):
        return True
    names = [row["key"] for row in extras if row["key"] != "force_xpath_parsing"]
    return len(set(names)) != len(names) or any(not _lookup_name(name) for name in names)


def lookup_with_ordered_protocol_rows(use, manifest):
    detail = _short_lookup(use)
    if detail is None or _missing_lookup_arguments(detail) or _lookup_has_other_unsupported_setting(use, manifest, detail):
        return False
    extras = detail["lookup_extras"]
    return _lookup_has_ordered_protocol_rows(extras) and all(
        _recognized_lookup_argument(value, manifest) for value in _evaluated_lookup_arguments(use, extras)
    )


def lookup_with_generic_calculations(use, manifest):
    detail = _short_lookup(use)
    if detail is None or _missing_lookup_arguments(detail) or _lookup_has_other_unsupported_setting(use, manifest, detail):
        return False
    extras = detail["lookup_extras"]
    values = _evaluated_lookup_arguments(use, extras)
    return (not _lookup_has_ordered_protocol_rows(extras)
            and all(_recognized_lookup_argument(value, manifest) for value in values)
            and any(not (_supported_lookup_value(value) or _native_lookup_integer_sum(value)) for value in values))


def _native_lookup_integer_sum(value):
    tree = expression_tree(value)
    if not tree or tree[:2] != ["binary", "+"]:
        return False
    left, right = tree[2:]
    return (
        left[0] == right[0] == "number" and type(left[1]) is type(right[1]) is int
        and 0 <= left[1] and 0 <= right[1] and left[1] + right[1] <= 2_147_483_647
        and value in (f"{left[1]} + {right[1]}", f"{left[1]}+{right[1]}")
    )


def lookup_with_native_integer_sum(use, manifest):
    """A whole-number addition Android may evaluate or send verbatim on the installed short detail."""
    detail = _short_lookup(use)
    if detail is None or _missing_lookup_arguments(detail) or _lookup_has_other_unsupported_setting(use, manifest, detail):
        return False
    if any(detail.get(key) is not None and not isinstance(detail[key], bool)
           for key in ("lookup_autolaunch", "lookup_display_results")):
        return False
    extras = detail["lookup_extras"]
    if _lookup_has_ordered_protocol_rows(extras) or any(row["key"] == "force_xpath_parsing" for row in extras):
        return False
    values = [extra["value"] for extra in extras]
    sums = [_native_lookup_integer_sum(value) for value in values]
    return any(sums) and all(is_sum or _supported_lookup_value(value) for value, is_sum in zip(values, sums))


def lookup_with_forced_extras(use, manifest):
    """Android treats this exact final control row as mode data and sends only evaluated arguments."""
    detail = _short_lookup(use)
    if detail is None or _missing_lookup_arguments(detail):
        return False
    extras = detail["lookup_extras"]
    if (not _lookup_rows(extras, {"key", "value"}) or len(extras) < 2
            or extras[-1] != {"key": "force_xpath_parsing", "value": "yes"}
            or _lookup_has_ordered_protocol_rows(extras)):
        return False
    arguments = extras[:-1]
    return (
        not _lookup_has_other_unsupported_setting(use, manifest, {**detail, "lookup_extras": arguments})
        and all(_supported_lookup_value(row["value"]) or _native_lookup_integer_sum(row["value"])
                for row in arguments)
    )


def lookup_outside_fixed_text(use, manifest):
    """The remaining active short-detail lookup settings beside a fixed-text action."""
    detail = _short_lookup(use)
    if detail is None or _missing_lookup_arguments(detail):
        return False
    if (_bare_relative_lookup_extra(use, detail) or _empty_lookup_result_header(detail)
            or lookup_with_native_integer_sum(use, manifest) or lookup_with_forced_extras(use, manifest)):
        return False
    return _lookup_has_other_unsupported_setting(use, manifest, detail) or lookup_with_nonliteral_arguments(use, manifest)


def _tabs(detail):
    return [tab for tab in (detail or {}).get("tabs") or [] if isinstance(tab, dict)]


def columns_above_the_first_tab(use, manifest):
    """``menus-and-case-lists/columns-above-the-first-tab-when-tabs-exist``: a detail whose first tab starts after its
    first column (``starting_index`` above 0), which HQ's Case Detail page refuses to save ("All properties must be
    below a tab", ``screen.js::save``) and Nova's reader refuses (``caseList/details.ts``, ``tabsColumnsAbove``). A
    use of the tabs or of any tab's start reads the detail's first tab; a start that is no number is no column
    above a tab."""
    at = _json(use)
    detail = at.nearest("Detail") if at is not None else None
    if detail is None:
        return None
    tabs = _tabs(detail)
    if not tabs:
        return False
    start = tabs[0].get("starting_index")
    return isinstance(start, int) and not isinstance(start, bool) and start > 0


def tab_condition_outside_case_scope(use, manifest):
    """``menus-and-case-lists/tab-display-condition-outside-its-case-scope``: a tab's display condition (``relevant``)
    that is no condition of the selected case: one Core's parse refuses. One whose structure
    ``_case_condition_type`` types as a truth value of the menu's case is out of the class; any other is undecided."""
    at = _json(use)
    tab = at.nearest("DetailTab") if at is not None else None
    if tab is None:
        return None
    text = tab.get("relevant")
    if not isinstance(text, str) or not text.strip():
        return False
    properties = _case_properties(use)
    return _scoped_verdict(at.app, text, lambda tree: _case_condition_type(tree, properties) == "boolean")


def _records_rows_typed(tree, app):
    """Whether a records tab's rows are the cases of one declared type, each predicate beside the type's one a
    condition of that type (``_case_predicate_scope``): ``instance('casedb')/casedb/case[@case_type = 'T'][...]``."""
    if tree[0] != "path":
        return False
    case_type, first, end = _case_predicate_scope(tree)
    if case_type is None or len(tree[4]) != 2:
        return False
    properties = (app.case_types or {}).get(case_type)
    if properties is None:
        return False
    for predicate in tree[3][first:end]:
        if predicate[:2] == ["binary", "="] and any(
            _bare_read(path, "attribute") == "case_type" and literal[0] == "text"
            for path, literal in (predicate[2:], list(reversed(predicate[2:])))
        ):
            continue
        if _case_condition_type(predicate, properties) != "boolean":
            return False
    return True


def tab_without_a_resolvable_row_source(use, manifest):
    """``menus-and-case-lists/detail-tab-without-a-resolvable-row-source``: a tab that lists records but names none it
    can read, as Nova's reader decides (``caseList/details.ts``, ``tabRowsMissing``, ``tabTypeInvalid`` and the
    rows' and filter's slots): rows turned on (``has_nodeset``) with neither rows (``nodeset``) nor a child type in
    the case type grammar (``nodeset_case_type``); a child type outside the grammar on a tab that lists children;
    rows or a child filter Core's parse refuses, and rows that are a literal, a value and no records. Rows that are
    one declared type's cases under conditions
    ``_case_condition_type`` types, and a child filter it types over the child type, are out of the class, as is
    every setting of a tab whose rows are off; a records tab's child type beside a search is the search's, which
    the use alone does not settle."""
    at = _json(use)
    tab = at.nearest("DetailTab") if at is not None else None
    if tab is None:
        return None
    active = tab.get("has_nodeset") is True
    nodes, child, filter_ = tab.get("nodeset"), tab.get("nodeset_case_type"), tab.get("nodeset_filter")
    custom = active and isinstance(nodes, str) and nodes != ""
    valid_child = isinstance(child, str) and MENU_PAGE_CASE_TYPE.fullmatch(child) is not None
    children = active and not custom and valid_child
    key = at.key
    if not active:
        return False
    if key == "has_nodeset":
        return not (custom or children)
    if key == "nodeset_case_type":
        if custom:
            return False if valid_child or not child else None
        return not children
    if key == "nodeset":
        if not custom:
            return False
        verdict = _scoped_verdict(at.app, nodes, lambda tree: _records_rows_typed(tree, at.app))
        tree = at.app.tree(nodes)
        # A literal is a value, never records a tab can list.
        return True if verdict is None and tree is not None and tree[0] in ("text", "number") else verdict
    if key == "nodeset_filter":
        if not children or not isinstance(filter_, str) or not filter_.strip():
            return False
        properties = (at.app.case_types or {}).get(child) or {}
        return _scoped_verdict(at.app, filter_, lambda tree: _case_condition_type(tree, properties) == "boolean")
    return None


def _defines_line(detail):
    """Whether a detail turns on the one-line context above a form that its own persistent tile does not replace
    (``caseList/details.ts``, ``definesLine``)."""
    return detail.get("persist_case_context") is True and not (
        detail.get("case_tile_template") and detail.get("persist_tile_on_forms") is True
    )


def form_context_expression_outside_case_scope(use, manifest):
    """``menus-and-case-lists/form-context-expression-outside-its-case-scope``: the line a case list puts above its
    forms (``persistent_case_context_xml`` of a short detail that turns the line on and whose own tile does not
    persist) that is no value of the selected case: one Core's parse refuses. A value ``_case_condition_type`` types,
    or a bare read of a declared property, is out of the class, as is the key wherever no line reads it."""
    at, detail, kind, module = _detail_of(use)
    if detail is None:
        return None
    text = detail.get("persistent_case_context_xml")
    if kind != "short" or not _defines_line(detail) or not isinstance(text, str) or not text.strip():
        return False
    properties = _case_properties(use)
    return _scoped_verdict(
        at.app,
        text,
        lambda tree: _bare_read(tree, "child") in properties or _case_condition_type(tree, properties) is not None,
    )


def form_context_without_a_compatible_tile(use, manifest):
    """``menus-and-case-lists/form-context-without-a-compatible-case-tile``: a case list whose context above a form
    names another menu (``persistent_case_tile_from_module``) that does not exist, lays out no tile, or lists another
    case type (a menu with neither a tile nor its own suite holds no context, another class), or that pulls a tile
    down (``pull_down_tile``) with no tile of its own that persists and no other menu's, as Nova's reader decides
    (``caseList/details.ts``, ``contextUnavailable``, ``inlineUnavailable``). Either key of a case detail reads
    nothing, another class."""
    at, detail, kind, module = _detail_of(use)
    if detail is None:
        return None
    if kind != "short":
        return False
    source_id = detail.get("persistent_case_tile_from_module")
    external = None
    if isinstance(source_id, str) and source_id:
        source = at.app.modules_by_id.get(source_id)
        pair = (source or {}).get("case_details")
        source_short = pair.get("short") if isinstance(pair, dict) and isinstance(pair.get("short"), dict) else {}
        if source is not None and not source_short.get("case_tile_template") and not source_short.get("custom_xml"):
            external = False  # a menu with no tile: the reader leaves the setting dormant
        elif source is None or not source_short.get("case_tile_template") or source.get("case_type") != module.get(
            "case_type"
        ):
            if at.key == "persistent_case_tile_from_module":
                return True
            external = False
        else:
            external = True
    if at.key == "persistent_case_tile_from_module":
        return False
    if at.key == "pull_down_tile":
        if detail.get("pull_down_tile") is not True:
            return False
        own = detail.get("case_tile_template") in ("custom", "icon_text_grid") and detail.get(
            "persist_tile_on_forms"
        ) is True
        return not (external or own)
    return None


def competing_form_context_values(use, manifest):
    """``menus-and-case-lists/two-different-values-for-the-same-form-context``: a case detail whose one-line context
    above a form differs from its case list's, both turning the line on (``_defines_line``): HQ's build writes one
    shared detail for both, of which Core keeps the last, so the Case List page shows a line the worker does not
    see. Nova's reader refuses the case detail's keys and reads the case list's (``caseList/details.ts``,
    ``competingLine``), so a use on the case list is out of the class."""
    at, detail, kind, module = _detail_of(use)
    if detail is None:
        return None
    if kind != "long":
        return False
    short = module["case_details"].get("short")
    if not isinstance(short, dict) or not _defines_line(short) or not _defines_line(detail):
        return False
    return short.get("persistent_case_context_xml", "case_name") != detail.get("persistent_case_context_xml", "case_name")


def independent_sort_without_scalar(use, manifest):
    """Classify the selected case's scalar independently of Nova's reader.
    An expression with an unresolved binding or function stays undecided."""
    at = _json(use)
    sort = at.nearest("SortElement") if at is not None else None
    if sort is None:
        return None
    text = sort.get("sort_calculation")
    if sort.get("field") != "" or not isinstance(text, str) or not text.strip():
        return False
    # Source-only variants have no build readings. Use the same HQ grammar
    # as the observer, so parity judges the calculation as well as its field.
    tree = expression_tree(text) if at.app.readings is None else at.app.tree(text)
    if tree is None:
        return None
    properties = (at.app.case_types or {}).get(_list_case_type(use)) or {}
    result = _case_order_type(tree, properties)
    return None if result is None else result == "collection"


def calculated_distance_without_property(use, manifest):
    """HQ's invisible temporary column has an empty field for Distance to evaluate."""
    at = _json(use)
    sort = at.nearest("SortElement") if at is not None else None
    if sort is None:
        return None
    calculation = sort.get("sort_calculation")
    return sort.get("type") == "distance" and sort.get("field") == "" and isinstance(calculation, str) and bool(calculation.strip())


_POINT_COMPONENT = re.compile(
    r"[\x00-\x20]*[+-]?(?:NaN|Infinity|(?:"
    r"(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?|"
    r"0[xX](?:[0-9A-Fa-f]+(?:\.[0-9A-Fa-f]*)?|\.[0-9A-Fa-f]+)[Pp][+-]?[0-9]+"
    r")[fFdD]?)[\x00-\x20]*"
)


def distance_without_coordinates(use, manifest):
    """Follow HQ's positional reference to the first column with that text.
    A status label is valid display text. With Distance, Core's GeoPointData
    instead needs two to four numbers. A text property can hold a point.
    """
    at, column, detail, kind, module = _column(use)
    if (kind != "short" or column is None or not column.get("useXpathExpression") or _format(column) != "plain"
            or at.key != "field" or not isinstance(at.value, str)):
        return False
    # HQ's get_sort_and_sort_only_columns keeps the last row for a field,
    # then applies positional aliases after matching literal fields. The
    # first occurrence of each alias determines its application order.
    sorts = {row["field"]: row for row in (detail.get("sort_elements") or [])
             if isinstance(row, dict) and isinstance(row.get("field"), str) and row["field"]}
    if not any(row.get("type") == "distance" for row in sorts.values()):
        return False
    columns = _columns(detail)
    if next((one for one in columns if one.get("field") == at.value), None) is not column:
        return False
    direct = {one.get("field") for one in columns if isinstance(one.get("field"), str)}
    winning = sorts.get(at.value)
    for field, row in sorts.items():
        if field in direct:
            continue
        match = CALCULATED_SORT_FIELD.match(field)
        if match and int(match.group(1)) < len(columns) and columns[int(match.group(1))].get("field") == at.value:
            winning = row
    if not winning or winning.get("type") != "distance":
        return False

    tree = expression_tree(at.value)
    if not tree:
        return None
    if _direct_case_child_count(tree):
        # On a Search row the children themselves are unavailable.
        return True if module and not _offers_search(module) else None

    # A numeric operation produces one number, even if its operand can
    # also be text. Establish the whole expression before using its type.
    search = "instance" in at.value and _search_calculation_placement(use) is True
    properties = {**_case_properties(use), "case_name": "text"}

    def invalid(node, *, known_name=None, excluded=()):
        text = _lookup_fixed_result_text(node)
        if text is not None:
            if not text:
                return False
            # DataUtil.splitOnSpaces drops empty components. GeoPointData.cast
            # reads each with Double.parseDouble, including altitude and accuracy.
            parts = [part for part in text.split(" ") if part]
            return not (2 <= len(parts) <= 4 and all(_POINT_COMPONENT.fullmatch(part) for part in parts))
        choice = _call_of(node, "if", 3) or _call_of(node, "cond", 3)
        if choice:
            test, yes, no = choice
            fixed = _fixed_search_test(test, on_case=True)
            if fixed is not None:
                return invalid(yes if fixed else no, known_name=known_name, excluded=excluded)
            if (test[:2] in (["binary", "="], ["binary", "!="]) and _column_property_name(test[2]) == "case_name"
                    and test[3][0] == "text" and test[3][1]):
                name = test[3][1]
                match, other = (yes, no) if test[1] == "=" else (no, yes)
                if known_name is not None:
                    return invalid(match if name == known_name else other, known_name=known_name)
                if name in excluded:
                    return invalid(other, excluded=excluded)
                results = [invalid(match, known_name=name), invalid(other, excluded=(*excluded, name))]
                if True in results:
                    return True
                return None if None in results else False
            return None
        if _case_condition_type(node, properties) in ("number", "boolean"):
            return True
        if (node[0] == "negative" or _scalar_column_conversion(node)
                or (node[0] == "binary" and node[1] in {"+", "-", "*", "div", "mod"})):
            if search:
                return True
            types, mixed = _case_row_types(node, properties, is_filter=False)
            if types == {"number"} and "operand" not in mixed:
                return True
        if search and _call_of(node, "count", 1):
            return True
        if prop := _column_property_name(node):
            return properties.get(prop) not in (None, "text", "geopoint")
        return None

    if search and (arms := _search_column_arms(tree)):
        # The search result and the local fallback share one sort.
        results = [invalid(arm) for arm in arms]
        if True in results:
            return True
        return None if None in results else False
    return invalid(tree)


def distance_on_translated_calculation(use, manifest):
    """The translated expression's sort node reads a calculated variable its template never defines."""
    at = _json(use)
    detail = at.nearest("Detail") if at is not None else None
    sort = at.nearest("SortElement") if at is not None else None
    if detail is None or sort is None:
        return None
    if sort.get("type") != "distance" or not sort.get("field"):
        return False
    columns = _columns(detail)
    named = _sorted_column(columns, sort["field"])
    if named is None:
        return False
    # A positional reference uses the named column's text to find the first column with that field.
    landing = next((column for column in columns if column.get("field") == named.get("field")), named)
    return bool(landing.get("useXpathExpression")) and _format(landing) == "translatable-enum"


def _same_projected_sort(module, expression):
    """HQ evaluates an override without the column's intermediate Text
    variable. Core's variable binding folds whitespace-only values to blank.
    Never substitute an ordinary branch for an entire Search expression.
    """
    tree = expression_tree(expression)
    if not tree:
        return False
    if module and module.get("search_config") and (
            _search_column_arms(tree) or any(
                path[1].startswith(("instance:search-input:results", "instance:results"))
                for path in _paths(tree))):
        return False

    if not any(next(_calls(tree, name), None) is not None for name in ("if", "cond", "coalesce")):
        return True

    def unchanged(value):
        if value[0] == "call":
            _, name, args = value
            if name in ("if", "cond") and args:
                return all(unchanged(choice) for choice in [*args[1::2], args[-1]])
            if name in ("coalesce", "concat", "string"):
                return all(unchanged(choice) for choice in args)
            if name in ("true", "false", "not", "count", "number", "string-length"):
                return True
        if value[0] == "text":
            return not value[1] or any(ord(c) > 32 for c in value[1])
        return value[0] in ("number", "negative", "binary")

    return unchanged(tree)


def beside_a_field_on_another_format(use, manifest):
    """``menus-and-case-lists/field-and-a-differing-sort-calculation-on-any-other-column``: a sort element
    with a field and a ``sort_calculation`` that differs from what its column (``_sorted_column``) shows, on a
    column whose format has no sort of its own. A calculated column's sort field whose calculation is that
    column's own expression is the class
    ``menus-and-case-lists/sort-calculation-equal-to-the-referenced-calculated-column`` (HELD), not this one."""
    at = _json(use)
    if at is None:
        return None
    detail = at.nearest("Detail")
    if detail is None:
        return None
    sort = at.nearest("SortElement")
    columns = _columns(detail)
    for each in [sort] if sort is not None else _sorts(detail):
        field, calculation = each.get("field"), each.get("sort_calculation")
        if not field or not calculation:
            continue
        column = _sorted_column(columns, field)
        if column is not None and calculation == column.get("field"):
            if not column.get("useXpathExpression") or _same_projected_sort(at.nearest(*MODULES), calculation):
                continue
        if column is None or _format(column) not in OWN_SORT_FORMATS:
            return True
    return False


def _module_of_detail(use):
    at = _json(use)
    if at is None:
        return None, None
    return at, at.nearest(*MODULES)


def empty_short_detail_another_selects_from(use, manifest):
    """``menus-and-case-lists/short-columns-empty-on-a-module-another-module-s-active-parent``: a module whose
    case list has no columns that another module's active parent selection names, or whose case tile
    another module's ``persistent_case_tile_from_module`` names, or that an advanced form's load lists cases
    from."""
    at, module = _module_of_detail(use)
    if module is None:
        return None
    short = ((module.get("case_details") or {}).get("short")) or {}
    if _columns(short):
        return False
    me = module.get("unique_id")
    for other in at.app.modules:
        if other is module:
            continue
        parent = other.get("parent_select") or {}
        if parent.get("active") and parent.get("module_id") == me:
            return True
        if (((other.get("case_details") or {}).get("short")) or {}).get("persistent_case_tile_from_module") == me:
            return True
        for form in _forms(other):
            for load in (form.get("actions") or {}).get("load_update_cases") or []:
                if isinstance(load, dict) and load.get("details_module") == me:
                    return True
    return False


def _case_list_form_reader(test):
    def reader(use, manifest):
        at, module = _module_of_detail(use)
        if module is None:
            return None
        form_id = (
            ((module.get("case_list_form") or {}).get("form_id"))
            if isinstance(module.get("case_list_form"), dict)
            else None
        )
        if not form_id:
            return False
        return test(at, module, form_id)

    return reader


def _registration_return_menu(at, module):
    seen = set()
    while module.get("put_in_root"):
        if id(module) in seen:
            return None
        seen.add(id(module))
        if not module.get("root_module_id"):
            return "root"
        module = at.app.root(module)
        if module is None:
            return None
    return module.get("unique_id")


def _registration_button_has_tile(module):
    return (((module.get("case_details") or {}).get("short")) or {}).get("case_tile_template") in (
        "custom", "icon_text_grid",
    )


def _hidden_registration_shares_return(at, module, form_id):
    if not module.get("put_in_root") or _registration_button_has_tile(module):
        return False
    form = at.app.forms_by_id.get(form_id) or {}
    workflow = form.get("post_form_workflow")
    if workflow in ("root", "module", "parent_module", "previous_screen") or (
        workflow == "form" and form.get("form_links")
    ):
        return False
    screen = _registration_return_menu(at, module)
    return screen is not None and any(
        host is not module
        and (not host.get("put_in_root") or _registration_button_has_tile(host))
        and (host.get("case_list_form") or {}).get("form_id") == form_id
        and _registration_return_menu(at, host) == screen
        for host in at.app.modules
    )


on_child_whose_parent_registers_same_form = _case_list_form_reader(_hidden_registration_shares_return)
on_child_whose_parent_registers_same_form.__doc__ = (
    """``menus-and-case-lists/case-list-form-on-a-child-put-in-root-module-whose-parent-s-case``."""
)

def _registration_has_mixed_forms(at, module, form_id):
    source = at.app.modules_by_id.get(module.get("source_module_id")) if module.get("doc_type") == "ShadowModule" else module
    if source is None or source.get("doc_type") == "AdvancedModule":
        return False
    return any(_requires(form) != "case" for form in _forms(source))


on_module_whose_forms_do_not_all_require_a_case = _case_list_form_reader(_registration_has_mixed_forms)
on_module_whose_forms_do_not_all_require_a_case.__doc__ = (
    """``menus-and-case-lists/case-list-form-on-a-module-whose-forms-do-not-all-require-a-case``."""
)

on_display_only_module_with_tile_list = _case_list_form_reader(
    lambda at, module, form_id: (
        bool(module.get("put_in_root"))
        and (((module.get("case_details") or {}).get("short")) or {}).get("case_tile_template")
        in ("custom", "icon_text_grid")
    )
)
on_display_only_module_with_tile_list.__doc__ = (
    """``menus-and-case-lists/case-list-form-on-a-put-in-root-module-whose-case-list-is-a-tile``."""
)


def default_on_multi_select_host(use, manifest):
    """``menus-and-case-lists/case-list-form-post-form-workflow-default-on-a-multi-select-host``: a registration
    form offered from a case list that selects several cases, whose ``post_form_workflow`` is ``default``: HQ's
    return frame carries the one new case into the selection (``CaseListFormWorkflow._get_stack_frames``)."""
    return _case_list_form_reader(
        lambda at, module, form_id: (
            ((module.get("case_list_form") or {}).get("post_form_workflow") or "default") == "default"
            and _multi_select(module)
        )
    )(use, manifest)


def _registration_return_search(at, module, form_id):
    if not _inline_search(module):
        return False
    registration = at.app.forms_by_id.get(form_id)
    if registration is None:
        return None
    if registration.get("post_form_workflow") == "root":
        return False
    # HQ's common-datum prefix excludes the standalone case-list entry.
    forms = _forms(module)
    if not forms:
        return False
    owner = at.app.module_of(registration)
    if (
        module.get("doc_type") != "Module"
        or module.get("root_module_id")
        or (module.get("parent_select") or {}).get("active")
        or _multi_select(module)
        or not owner
        or registration.get("doc_type") != "Form"
        or (owner.get("parent_select") or {}).get("active")
        or any(form.get("doc_type") != "Form" for form in forms)
    ):
        return None
    if any(_requires(form) != "case" for form in forms):
        return False

    # A basic standalone registration contributes its own new-case datum.
    # Child actions and advanced entries need the built datum-to-source match.
    case_type = module.get("case_type")
    if any(subcase.get("case_type") == case_type and _active(subcase) for subcase in _subcases(registration)):
        return None
    action = _actions(registration).get("open_case")
    if not case_type or owner.get("case_type") != case_type or not _active(action):
        return False
    if (
        _requires(registration) != "none"
        or registration.get("form_links")
        or registration.get("post_form_workflow") not in (None, "", "default")
        or (module["case_list_form"].get("post_form_workflow") or "default") not in ("case_list", "default")
    ):
        return None
    return _condition(action) == "if"


def registration_return_search_needs_created_case(use, manifest):
    """HQ's CaseListFormWorkflow keeps the inline query before the case
    selection it cuts. In a basic case-first menu with a standalone
    registration of its type, the query takes the registration's allocated
    ID. An active conditional create may leave that ID without a case.
    Advanced, parent and subcase datum matches require the built frame.
    """
    return _case_list_form_reader(_registration_return_search)(use, manifest)


def put_in_root_beside_an_endpoint_inline_search_or_form_return(use, manifest):
    """``menus-and-case-lists/put-in-root-session-endpoint-id-or-inline-search-or-an-end-of``: a module that shows
    its forms in the menu above (``put_in_root``) beside one of what HQ's build refuses there: its own
    ``session_endpoint_id``, inline search (``util.py::module_uses_inline_search``), or a ``form_links`` entry
    anywhere in the app that names it by ``module_unique_id`` with no ``form_id`` (``helpers/validators.py``:
    ``endpoint to display only forms``, ``inline search to display only forms``, ``form link to display only
    forms``). An end-of-form return to it (a form of its own whose ``post_form_workflow`` is ``module``, or a form
    of a child module's whose is ``parent_module``) is the form's own class
    (``forms-and-case-writes/post-form-workflow-hq-s-build-refuses-module-in-a-put-in-root``), at the form."""
    at, module = _module_of_detail(use)
    if module is None:
        return None
    if not module.get("put_in_root"):
        return False
    if module.get("session_endpoint_id") or _inline_search(module):
        return True
    me = module.get("unique_id")
    for other in at.app.modules:
        for form in _forms(other):
            for link in form.get("form_links") or []:
                if isinstance(link, dict) and link.get("module_unique_id") == me and not link.get("form_id"):
                    return True
    return False


def case_list_endpoint_on_a_put_in_root_module(use, manifest):
    """``menus-and-case-lists/case-list-session-endpoint-id-on-a-put-in-root-module``: a module's
    ``case_list_session_endpoint_id`` beside its ``put_in_root``, whose endpoint HQ builds through the menu above
    and never the list. In the app JSON, a module whose ``case_list_session_endpoint_id`` is not blank and whose
    ``put_in_root`` is true. In a suite, the endpoint itself: HQ's navigation frame for a module's endpoint
    (``post_process/endpoints.py::EndpointsHelper._make_session_endpoint``, the stack's last ``<push>``) starts with
    the command ``id_strings.py::menu_id`` names (``workflow.py::WorkflowHelper.get_frame_children``), which for a
    ``put_in_root`` module is no command at all (the first menu) or its parent's menu, and a form's endpoint names
    the form's entry command after it. So a use outside an ``<endpoint>`` is no use of the class; a frame with no
    command is in it, since only a ``put_in_root`` module's endpoint goes through the first menu; a frame whose
    last command is an entry's is a form's endpoint, and one whose last command names a menu no other ``<menu>``
    shares the id of is that menu's own; a menu id several ``<menu>`` elements share holds a ``put_in_root``
    module beside its parent (``suite_xml/sections/menus.py::MenuContributor``), whose endpoints the suite alone
    does not tell apart (None)."""
    at = use.at
    if isinstance(at, XmlAt):
        endpoint = next(
            (node for node in at.element.iterancestors() if isinstance(node.tag, str) and _local(node) == "endpoint"),
            at.element if _local(at.element) == "endpoint" else None,
        )
        if endpoint is None:
            return False
        stacks = [child for child in _children(endpoint) if _local(child) == "stack"]
        pushes = [push for stack in stacks for push in _children(stack) if _local(push) == "push"]
        if not pushes:
            return False
        commands = [child for child in _children(pushes[-1]) if _local(child) == "command"]
        if not commands:
            return True
        named = _literal_text(commands[-1].get("value"))
        if named is None:
            return None
        root = at.document.root
        entries = {
            command.get("id")
            for entry in root.iter()
            if isinstance(entry.tag, str) and _local(entry) == "entry"
            for command in _children(entry)
            if _local(command) == "command"
        }
        if named in entries:
            return False
        menus = [menu for menu in root.iter() if isinstance(menu.tag, str) and _local(menu) == "menu"]
        return None if sum(menu.get("id") == named for menu in menus) > 1 else False
    at = _json(use)
    if at is None:
        return None
    module = at.nearest(*MODULES)
    if module is None:
        return None
    return bool(module.get("case_list_session_endpoint_id")) and bool(module.get("put_in_root"))


def _literal_text(text):
    """The text of an expression that is one string literal, read with Core's lexer (``proof/rules/_xpath.py``);
    None for any other expression."""
    found = xpath_tokens(text or "")
    if not found or len(found) != 1 or found[0].kind != "STR":
        return None
    return found[0].text[1:-1]


def _screen_of(app, module):
    """The module whose screen lists a module's forms, or None for the app's first menu
    (``lib/domain/menuScreens.ts::menuScreenOf``, over HQ's ``put_in_root``): a module that does not show its forms
    above lists them on its own screen; one that does, on its parent's where the parent keeps its screen, and on
    the first menu otherwise."""
    if not module.get("put_in_root"):
        return module
    parent = app.root(module)
    if parent is not None and not parent.get("put_in_root"):
        return parent
    return None


def _form_needs_no_case(app, form, module):
    """Whether a form's entry asks for no case (``models/forms.py``: a basic form's ``requires_case``, an advanced
    form's load that is not auto-selected, a shadow form's source's); a module with no case type loads none."""
    if not module.get("case_type"):
        return True
    if (form.get("doc_type") or "Form") == "ShadowForm":
        source = app.forms_by_id.get(form.get("shadow_parent_form_id"))
        return True if source is None else _form_needs_no_case(app, source, app.module_of(source) or module)
    if form.get("doc_type") == "AdvancedForm":
        loads = (form.get("actions") or {}).get("load_update_cases") or []
        return not any(isinstance(load, dict) and not load.get("auto_select") for load in loads)
    return _requires(form) not in ("case", "referral")


def _first_chosen_type(app, module):
    """The case type a module's entries choose first: its parent selection's, where one is active, else its own."""
    parent = module.get("parent_select") or {}
    if parent.get("active"):
        selected = app.modules_by_id.get(parent.get("module_id"))
        if selected is not None:
            return selected.get("case_type")
    return module.get("case_type")


def _screen_chooses_no_case_first(app, module):
    """Whether the screen that lists a module's forms lets a worker choose a form before any case, by the rule
    Nova's gate holds (``lib/domain/menuScreens.ts::screenCaseFirstBlocker``): the first menu; a screen with a form
    that needs no case; a screen whose menus choose different cases first. Core asks one question of every entry a
    screen lists (``CommCareSession.getDataNeededByAllEntries``), so any of the three lists the forms first."""
    screen = _screen_of(app, module)
    if screen is None:
        return True
    contributors = [other for other in app.modules if _screen_of(app, other) is screen]
    for contributor in contributors:
        if any(_form_needs_no_case(app, form, contributor) for form in _forms(contributor)):
            return True
    return len({_first_chosen_type(app, contributor) for contributor in contributors}) > 1


def _reads_chosen_case(app, text):
    """Whether a display condition reads the case a menu chooses: a hashtag of it, by HQ's own test of the text
    (``xpath.py::_ensure_no_case_references``: ``#case``, ``#parent``, ``#host``), or a read of a session datum
    (Core's parse: a path from ``instance('commcaresession')`` through ``session/data``), which no screen supplies
    before a case is chosen; None where neither is found and Core's parse of the text is not at hand."""
    if any(hashtag in text for hashtag in ("#case", "#parent", "#host")):
        return True
    parsed = app.parsed(text)
    if parsed is None or "error" in parsed:
        return None
    return any(
        path["instance"] == "commcaresession" and path["steps"][:2] == ["session", "data"]
        for path in parsed["instancePaths"]
    )


def form_filter_reads_case_off_a_case_first_screen(use, manifest):
    """``menus-and-case-lists/form-filter-reading-the-case-on-a-screen-that-chooses-no-case-first``: a
    ``form_filter`` that reads the form's case (``_reads_chosen_case``) where the screen that lists the form lets a
    worker choose the form before any case (``_screen_chooses_no_case_first``), so the condition reads a case that
    is not chosen yet. Wider than HQ's own build error, which reads the form's module alone
    (``helpers/validators.py``, ``CaseXPathValidationError``)."""
    at, form = _form(use)
    if form is None:
        return None
    text = form.get("form_filter")
    if not isinstance(text, str) or not text.strip():
        return False
    module = at.app.module_of(form)
    if module is None:
        return None
    if not _screen_chooses_no_case_first(at.app, module):
        return False
    return _reads_chosen_case(at.app, text)


def _root_reader(test):
    """A reader of the module a use's module sits under (``root_module_id``), on a module and a suite menu
    alike where the suite does not settle it (None there)."""

    def reader(use, manifest):
        at, module = _module_of_detail(use)
        if module is None:
            return None
        root = at.app.root(module)
        if root is None:
            return False
        return test(at, module, root)

    return reader


names_a_training_module = _root_reader(lambda at, module, root: bool(root.get("is_training_module")))
names_a_training_module.__doc__ = """``menus-and-case-lists/any-module-under-a-training-menu``."""

names_a_shadow_module = _root_reader(
    lambda at, module, root: (
        root.get("doc_type") == "ShadowModule" and (None if module.get("doc_type") == "ShadowModule" else True)
    )
)
names_a_shadow_module.__doc__ = """``menus-and-case-lists/any-other-module-under-a-shadow-menu``: a module under a
shadow menu; a shadow under one may be one of HQ's child mirrors, which the export alone does not tell (None)."""

grandchild = _root_reader(
    lambda at, module, root: root.get("doc_type") != "ShadowModule" and bool(root.get("root_module_id"))
)
grandchild.__doc__ = """``menus-and-case-lists/child-menu-deeper-than-one-tier-grandchild``."""


def training_module(use, manifest):
    """``menus-and-case-lists/module-with-is-training-module-true-training-menu-root-training``."""
    at, module = _module_of_detail(use)
    return None if module is None else bool(module.get("is_training_module"))


def active_detail_customization(use, manifest):
    """HQ's DetailContributor reads custom XML and a variable dictionary on case details.
    A built variable alone does not say how it was authored. Reference details are never built.
    """
    at, module = _module_of_detail(use)
    if module is None or at is None:
        return None
    pair = module.get("case_details")
    if not isinstance(pair, dict) or not any(at.owner is pair.get(side) for side in ("short", "long")):
        return None
    if at.key == "custom_xml" and isinstance(at.value, str):
        return bool(at.value)
    if at.key == "custom_variables_dict" and isinstance(at.value, dict):
        return bool(at.value)
    return None


def custom_assertions_non_empty(use, manifest):
    """``menus-and-case-lists/custom-assertions-module-non-empty``."""
    at, module = _module_of_detail(use)
    return None if module is None else bool(module.get("custom_assertions"))


def _parent_select_reader(test, *, missing=False):
    """A reader of an active parent selection's target; ``missing`` is its answer for a ``module_id`` that names no
    menu of the app."""

    def reader(use, manifest):
        at, module = _module_of_detail(use)
        if module is None:
            return None
        parent = module.get("parent_select") or {}
        if not parent.get("active"):
            return False
        target = at.app.modules_by_id.get(parent.get("module_id"))
        if target is None:
            return missing
        return test(at, module, target)

    return reader


# A module_id naming no menu is an invalid candidate, which the entry names beside a multi-select one (and HQ's build
# refuses as ``invalid parent select id``, which the bar reports as well).
names_a_multi_select_module = _parent_select_reader(lambda at, module, target: _multi_select(target), missing=True)
names_a_multi_select_module.__doc__ = """
``menus-and-case-lists/parent-select-module-id-naming-a-multi-select-module-or-an``: an active parent selection
naming a multi-select module, which the editor never offers (an invalid candidate and a cycle are HQ's build's:
``invalid parent select id``, ``parent cycle``)."""


def _survey_parent(at, module, target):
    if target.get("case_type"):
        return False
    if (module.get("case_list") or {}).get("show") or any(_requires(form) == "case" for form in _forms(module)):
        return True
    return None  # the chain of another module's parent selection through this one


names_a_survey_module = _parent_select_reader(_survey_parent)
names_a_survey_module.__doc__ = (
    """``menus-and-case-lists/parent-select-naming-a-survey-module-on-a-child-that-shows-its``."""
)


def _max_select_number(value):
    """A list's ``max_select_value`` as Nova's reader reads it (``caseList/details.ts::readSelection``): a number,
    False for null (HQ's model's ``None``, for which HQ's build writes no ``max-select-value`` and Core takes 100), and
    None for any other value, which HQ's model refuses as it wraps the app (``IntegerProperty``, an
    ``AssertTypeProperty``), so no source HQ serves holds it and the reader leaves it unclaimed."""
    if value is None:
        return False
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value


def zero_or_below_minus_one(use, manifest):
    """``menus-and-case-lists/detail-max-select-value-of-0-or-below-1-on-a-multi-select-basic``: a
    multi-select basic case list whose ``max_select_value`` is 0 or below -1; in a suite, an instance datum's
    ``max-select-value`` of 0 or below -1."""
    at = use.at
    if isinstance(at, XmlAt) and at.document.kind == "runtime":
        value = at.element.get("max-select-value")
        try:
            number = int(value)
        except (TypeError, ValueError):
            return None
        return number == 0 or number < -1
    at, module = _module_of_detail(use)
    if module is None:
        return None
    short = ((module.get("case_details") or {}).get("short")) or {}
    if (module.get("doc_type") or "Module") != "Module" or not short.get("multi_select"):
        return False
    value = _max_select_number(short.get("max_select_value"))
    if value is None or value is False:
        return value
    return value == 0 or value < -1


def fails_filter_xpath_check(use, manifest):
    """``menus-and-case-lists/detail-filter-failing-etree-xpath-dummy-filter``: in a basic or shadow module
    HQ's build refuses it (``invalid filter xpath``), which the bar reports; in an advanced module, a filter
    Core cannot parse, which the observation reads only where the filter's text is an expression it parsed
    (None otherwise)."""
    at, module = _module_of_detail(use)
    if module is None:
        return None
    if (module.get("doc_type") or "Module") != "AdvancedModule":
        return False
    detail = at.nearest("Detail") or {}
    text = detail.get("filter")
    if not text:
        return False
    parsed = at.app.parsed(text)
    return None if parsed is None else "error" in parsed


# Case search in a suite ----------------------------------------------------------


@cache
def _reserved_request_keys(manifest):
    """The prompt names HQ takes as request configuration rather than a search
    (``case-search/a-prompt-that-reaches-hq-as-its-own-key-named-as-a-config-keys``): each
    ``CONFIG_KEYS_MAPPING`` key and value and ``CASE_SEARCH_TAGS_MAPPING`` key, as the surface's ``csql-key``
    items record them, and ``include_closed``, ``commcare_blacklisted_owner_ids``, ``commcare_project`` and
    ``_xpath_query``."""
    keys = {"include_closed", "commcare_blacklisted_owner_ids", "commcare_project", "_xpath_query"}
    for name in manifest.family("csql-key"):
        item = manifest.item(f"csql-key:{name}") or {}
        roles = set(item.get("roles") or ())
        if roles & {"configuration", "tag"}:
            keys.add(name)
        if item.get("configField"):
            keys.add(item["configField"])
    return frozenset(keys)


def reserved_request_key(use, manifest):
    """A prompt whose name HQ reads as request configuration, a tag, an ignored key, the owner exclusion, the
    project, CSQL or a reverse-index filter (``indices.<identifier>``)."""
    at = use.at
    if isinstance(at, XmlAt) and at.document.kind == "runtime":
        name = at.element.get("key")
    else:
        at = _json(use)
        prompt = at.nearest("CaseSearchProperty") if at is not None else None
        if prompt is None:
            return None
        name = prompt.get("name")
    if not name:
        return False
    return name in _reserved_request_keys(manifest) or (str(name).startswith("indices.") and "/" not in name)


def _instance_in(use):
    """The suite ``<instance>`` a use sits on and the ``<entry>`` that declares it, or (instance, None)."""
    at = _xml(use, "runtime")
    if at is None or _local(at.element) != "instance":
        return None, None
    node = at.element.getparent()
    while node is not None and _local(node) not in ("entry", "remote-request", "detail", "menu"):
        node = node.getparent()
    return at.element, (node if node is not None and _local(node) == "entry" else None)


def _entry_loads_query(entry, storage, before_detail=None):
    """The named storage loaded by the session before it shows a detail or opens the form."""
    session = next((child for child in _children(entry) if _local(child) == "session"), None)
    if session is None:
        return False
    for step in _children(session):
        if before_detail and step.get("detail-select") == before_detail:
            break
        if _local(step) == "query" and step.get("storage-instance") == storage:
            return True
    return False


def _instance_reads(use):
    """The expression a use of an instance's scheme sits on, in a form or an app JSON's slot, where HQ's build
    reads each instance id it holds (``models/forms.py``'s ``add_missing_instances``, and the suite it writes from
    a slot): its document and the ids its paths read from ``instance()``, by Core's parse of it. (None, None) for a
    use on no such expression (a suite's declaration); (document, None) where the records hold no parse of it."""
    document, text = _expression_at(use)
    if document is None or document.kind == "runtime" or text is None:
        return None, None
    parsed = document.parsed(text)
    if parsed is None or "error" in parsed:
        return document, None
    return document, {path["instance"] for path in parsed["instancePaths"]}


def _form_entries(form):
    """Each ``<entry>`` of the suites the check reads beside a form (``Form.entry_suites``) that opens it (its
    ``<form>`` names the form's namespace)."""
    if form.xmlns is None:
        return []
    return [
        entry
        for suite in form.entry_suites
        for entry in _children(suite)
        if _local(entry) == "entry"
        and any(_local(child) == "form" and (child.text or "").strip() == form.xmlns for child in _children(entry))
    ]


def _command_literal(command):
    """The command a stack frame's ``<command>`` names: its ``value``'s one string literal, read through Core's
    lexer, or None where it names its value otherwise."""
    found = xpath_tokens(command.get("value") or "")
    return found[0].text[1:-1] if found is not None and len(found) == 1 and found[0].kind == "STR" else None


def _frame_commands(frame):
    """The command each ``<command>`` of a stack frame names, in order (``_command_literal``)."""
    return [_command_literal(command) for command in _children(frame) if _local(command) == "command"]


def _entries_showing(root, detail_id):
    """Each ``<entry>`` or ``<remote-request>`` of a suite one of whose datums shows the detail ``detail_id`` as its
    list: a ``<datum>``, or the ``<instance-datum>`` of a list that selects several cases
    (``suite_xml/xml_models.py::InstanceDatum``, which ``Entry.all_datums`` reads beside ``<datum>``)."""
    return [
        entry
        for entry in _children(root)
        if _local(entry) in ("entry", "remote-request")
        and any(
            isinstance(datum.tag, str)
            and _local(datum) in ("datum", "instance-datum")
            and datum.get("detail-select") == detail_id
            for datum in entry.iter()
        )
    ]


def _reached_without_a_query(entry, storage):
    """Whether a suite opens an entry's form with no query for the requested storage on the session's frame (True), only after one (False),
    or does not say (None).

    Core opens the form from the frame the session is in when the entry's last step is met. A menu's command
    begins that frame and the entry's own session fills it, and a stack's ``<create>`` begins a frame of its own
    steps (``CommCareSession.processStackOp``, ``createFrame``), so either holds a query only where the entry's
    session or the frame's steps before the command hold one. A ``<push>`` adds its steps to the frame the session
    is in (``performPush``). A deep link's ``<endpoint>`` runs its stack on a session it starts empty (Formplayer's
    ``MenuController.navigateToEndpoint`` builds a new menu session, ``MenuSessionRunnerService.
    advanceSessionWithEndpoint`` runs the operations; Android's ``AndroidSessionWrapper.executeEndpointStack``), so
    its ``<push>`` holds a query exactly where its steps before the command do, as a ``<create>``'s. Elsewhere, a
    case list's action, HQ's Register action after an empty search among them
    (``suite_xml/sections/details.py::get_case_list_form_action``, a ``PushFrame``), pushes onto the frame of the
    entry or search whose datum shows that list, which holds its query where that one's session does; a push
    anywhere else is not read here. A menu held off the menu (``_puts_off_the_menu``) offers its commands to no
    one. Where the suite reaches the entry by none of these, it does not say how the form opens, and the entry's
    own session is read."""
    root = entry.getparent()
    command = _command_id(entry)
    if root is None or command is None:
        return not _entry_loads_query(entry, storage)
    own = _entry_loads_query(entry, storage)
    verdicts = set()
    for menu in _children(root):
        if _local(menu) != "menu" or not any(
            _local(child) == "command" and child.get("id") == command for child in _children(menu)
        ):
            continue
        off = _puts_off_the_menu(menu.get("relevant"))
        if off is None:
            verdicts.add(None)
        elif not off:
            verdicts.add(not own)
    for frame in root.iter():
        if not isinstance(frame.tag, str) or _local(frame) not in ("create", "push"):
            continue
        names = _frame_commands(frame)
        if command not in names:
            if None in names:
                verdicts.add(None)
            continue
        if _local(frame) == "create" or any(_local(at) == "endpoint" for at in frame.iterancestors()):
            queried = False
            for step in _children(frame):
                if _local(step) == "command" and _command_literal(step) == command:
                    break
                queried = queried or (_local(step) == "query" and step.get("id") == storage)
            verdicts.add(not (own or queried))
            continue
        detail = next((at for at in frame.iterancestors() if _local(at) == "detail"), None)
        if detail is None:
            verdicts.add(None)
            continue
        showing = _entries_showing(root, detail.get("id"))
        verdicts.update(not (own or _entry_loads_query(shown, storage, detail.get("id"))) for shown in showing)
    if True in verdicts:
        return True
    if None in verdicts:
        return None
    return False if verdicts else not own


def non_inline_search_form(prefix):
    source_prefix = "jr://instance/search-input/" if prefix == "search-input" else "jr://instance/remote/"

    def storage_id(instance_id, source):
        if source and source.startswith(source_prefix):
            return source[len(source_prefix):]
        if instance_scheme(instance_id) == prefix:
            if prefix == "results":
                return instance_id
            return instance_id.partition(":")[2] or None
        return None

    def reader(use, manifest):
        document, read = _instance_reads(use)
        if document is not None:
            if document.kind != "xform":
                return False
            if read is None:
                return None
            sources = dict(document.declared_instances)
            storage = {value for instance_id in read if (value := storage_id(instance_id, sources.get(instance_id)))}
            if not storage:
                return False
            entries = _form_entries(document)
            if not entries:
                return None
            verdicts = {_reached_without_a_query(entry, value) for entry in entries for value in storage}
            return True if True in verdicts else None if None in verdicts else False
        instance, entry = _instance_in(use)
        if instance is None:
            return None
        storage = storage_id(instance.get("id") or "", instance.get("src"))
        if entry is None or storage is None:
            return False
        return _reached_without_a_query(entry, storage)

    reader.__doc__ = (
        f"An ``{prefix}`` instance a form's entry declares, or a form's expression reads, where the suite opens the"
        " form with no query on the session's frame (``_reached_without_a_query``): reached through a search that"
        " is not inline, the search's ``<rewind>`` drops the step that loads it"
        " (``SessionFrame.rewindToMarkAndSet``). A form HQ's Register action opens after an empty inline search"
        " (the no-matches form, in a menu held off the menu) is pushed onto the searching entry's frame, which holds"
        " the query. An app JSON's slot is evaluated outside a form."
    )
    return reader


# The sources a ``locations`` instance takes: HQ's hierarchical fixture, and its flat one; and the flag under which
# HQ's build chooses the hierarchical one (``corehq/toggles/__init__.py::HIERARCHICAL_LOCATION_FIXTURE``).
HIERARCHICAL_LOCATIONS = "jr://fixture/commtrack:locations"
FLAT_LOCATIONS = "jr://fixture/locations"
HIERARCHICAL_LOCATION_FIXTURE = "HIERARCHICAL_LOCATION_FIXTURE"


def _locations_source(source):
    if source == HIERARCHICAL_LOCATIONS:
        return True
    if source == FLAT_LOCATIONS:
        return False
    return None


def hierarchical_locations(use, manifest):
    """``expressions-and-data/commtrack-locations-hierarchical``: a ``locations`` instance a suite declares from
    HQ's hierarchical fixture, ``jr://fixture/commtrack:locations``, which HQ chooses only under
    ``HIERARCHICAL_LOCATION_FIXTURE`` with the flat fixture off
    (``suite_xml/post_process/instances.py::location_fixture_instances``), or a form's expression reading an
    instance its form declares from it. The flat ``jr://fixture/locations`` is not, and another source is not this
    class's to say (None). An app JSON slot's read takes the source HQ's build chooses as it writes the suite: the
    flat one in a project space without ``HIERARCHICAL_LOCATION_FIXTURE``, by the configurations the app was sent
    under (``App.configurations``), and with the flag on, the one its location settings choose, which no export
    carries (None)."""
    document, read = _instance_reads(use)
    if document is not None and document.kind == "app":
        if read is None or not any(instance_id.split(":", 1)[0] == "locations" for instance_id in read):
            return None if read is None else False
        configurations = document.configurations
        if configurations is None or any(HIERARCHICAL_LOCATION_FIXTURE in each.flags for each in configurations):
            return None
        return False
    if document is not None:
        if read is None:
            return None
        declarations = dict(document.declared_instances)
        if isinstance(document, Form) and read - set(declarations):
            declarations = {**document.working_instances, **declarations}
        verdicts = {
            _locations_source(source) for instance_id, source in declarations.items() if instance_id in read
            and source in (FLAT_LOCATIONS, HIERARCHICAL_LOCATIONS)
        }
        if True in verdicts:
            return True
        return False if verdicts == {False} else None
    instance, _ = _instance_in(use)
    if instance is None:
        return None
    return _locations_source(instance.get("src"))


def legacy_after_query(use, manifest):
    """``expressions-and-data/legacy-search-input-read-after-the-query-in-the-results-detail``: the legacy
    bare ``search-input`` instance declared by a form's entry or a detail, read after the query; in an app JSON, a
    case list column's or filter's read of it, or a form link's, which HQ's build writes into a detail and an
    entry's stack. A form's own read is the form's class, and a display condition's is a menu's."""
    document, read = _instance_reads(use)
    if document is not None:
        if document.kind != "app":
            return False
        if read is None:
            return None
        at = use.at
        return "search-input" in read and at.nearest("Detail", "FormLink", "FormDatum") is not None
    at = _xml(use, "runtime")
    if at is None or _local(at.element) != "instance":
        return None
    if at.element.get("id") != "search-input":
        return False
    node = at.element.getparent()
    while node is not None and _local(node) not in ("entry", "detail", "remote-request"):
        node = node.getparent()
    return node is not None and _local(node) in ("entry", "detail")


def _search_answers_read_outside_the_results(use, slots):
    """Whether a use of a Search's answers (``search-input:<id>``) reads ``search-input:results`` in one of ``slots``
    (each ``(the slot's key, whether the use's place is that slot)``) on a menu whose own search is not inline: the
    circumstance both workers were walked over (``proof/webapps/test_search.py``,
    ``proof/android/test_case_lists.py``, ``test_*_reads_search_answers_outside_the_results_detail``). A menu offers
    a search where its search has a field or a default (``util.py::module_offers_search``). None where the records
    hold no parse of the use's expression. A suite's declaration of the instance is no read in these slots: the
    class is decided where the app JSON holds the read, and Nova writes no such read (the results-detail entry it
    sat under before was one Nova does not hold)."""
    document, read = _instance_reads(use)
    if document is None or document.kind != "app":
        return False
    if read is None:
        return None
    if "search-input:results" not in read:
        return False
    at = use.at
    module = at.nearest(*MODULES)
    config = module.get("search_config") if module is not None else None
    if not isinstance(config, dict) or config.get("inline_search") is True:
        return False
    if not (config.get("properties") or config.get("default_properties")):
        return False
    return any(at.key == key and place(at, module) for key, place in slots)


def _case_list_filter_of(at, module):
    """Whether ``at`` is the filter of the menu's own case list, its short detail's, the one HQ's build writes
    (``entries.py::EntriesHelper.get_filter_xpath``)."""
    pair = module.get("case_details")
    return isinstance(pair, dict) and pair.get("short") is at.owner


def search_answers_read_before_a_search(use, manifest):
    """``expressions-and-data/search-input-results-read-before-a-search-loads-it``: a read of ``search-input:results``
    (``_search_answers_read_outside_the_results``) in the case list's filter, the search button's display condition
    or the form context line. No detail of the search holds these: the search results details copy the case list's
    two details (``models/modules.py::Module.search_detail``), while HQ writes the filter into the menu's own case
    list (``entries.py::EntriesHelper.get_filter_xpath``), the button's condition into the case list's search
    action alone (``details.py::DetailContributor._get_relevant_expression``) and the context line into its own
    detail (``_get_persistent_case_context_detail``), and CommCare reads each before a search has loaded the
    answers. A detail tab's nodeset filter is copied into the search results detail and is no use of this class."""
    return _search_answers_read_outside_the_results(use, (
        ("filter", _case_list_filter_of),
        ("search_button_display_condition", lambda at, module: at.nearest("CaseSearch") is not None),
        ("persistent_case_context_xml", lambda at, module: at.nearest("Detail") is not None),
    ))


def search_answers_read_in_a_menu_display(use, manifest):
    """``expressions-and-data/search-input-results-read-in-a-menu-s-display-condition-or-badge``: a read of
    ``search-input:results`` (``_search_answers_read_outside_the_results``) in a menu's display condition or its
    badge (a ``CustomIcon`` whose form is ``badge``), which HQ writes on the menu
    (``suite_xml/sections/menus.py::MenuContributor._generate_menu``) and CommCare reads as it lists the app's menus,
    before any search has loaded the answers (``MenuLoader.getMenuDisplayables``)."""
    return _search_answers_read_outside_the_results(use, (
        ("module_filter", lambda at, module: at.owner is module),
        ("xpath", lambda at, module: at.nearest("CustomIcon") is not None and at.owner.get("form") == "badge"),
    ))


def runtime_query_structure(use, manifest):
    """``case-search/property-names-operators-or-function-names-computed-at-runtime``: an ``_xpath_query``
    whose CSQL holds a value only the run time knows where a property or function name stands: HQ's CSQL
    parser reads the hole Core's reading leaves there (``proof.observe.manifest.CSQL_HOLE``) as a
    comparison's property or a call's name. A hole spliced in unquoted anywhere but on a comparison's value
    side may stand for either, which the reading does not tell (None)."""
    at = _json(use)
    if at is None:
        return None
    entry = at.nearest("DefaultCaseSearchProperty")
    if entry is None or entry.get("property") != "_xpath_query":
        return False
    readings = at.app.readings
    strings = readings.strings.get(entry.get("defaultValue")) if readings is not None else None
    if strings is None or "error" in strings:
        return None
    unsure = False
    for string in strings["strings"]:
        reading = readings.csql.get(string) or ()
        comparisons = [item for item in reading if item[0] == "cmp"]
        if any(item[2] == "hole" for item in comparisons) or any(
            item[0] == "fn" and item[1] in CSQL_HOLES for item in reading
        ):
            return True
        steps = sum(1 for item in reading if item[0] == "step" and item[1] in CSQL_HOLES)
        unsure = unsure or steps > sum(1 for item in comparisons if item[3] == "hole")
    return None if unsure else False


def _comparisons(use):
    at = use.at
    if not isinstance(at, CsqlAt):
        return None
    return [item for item in at.reading if item[0] == "cmp"]


def _typed_value(side, manifest):
    """Whether HQ's comparison reads a value side as a number, date or datetime (True), as other text (False),
    or as a value only the run time knows, which the export does not settle (None): a call to one of HQ's
    value functions that gives a date, datetime or number is typed (``XPATH_VALUE_FUNCTIONS``), and so is the
    device's today(), which the run time always writes as a date (``hole-date``)."""
    if side in ("number", "date", "datetime", "hole-date"):
        return True
    if side in ("text", "invalid-date"):
        return False
    if side.startswith("function:"):
        name = side.split(":", 1)[1]
        item = manifest.item(f"csql-fn:{name}") or {}
        return True if item.get("kind") == "value" and name != "unwrap-list" else None
    return None


@cache
def _datetime_metadata(manifest):
    return {
        name
        for name in manifest.family("csql-metadata")
        if (manifest.item(f"csql-metadata:{name}") or {}).get("isDatetime")
    }


def untyped_right_side(use, manifest):
    """``case-search/p-whose-right-side-is-not-a-number-date-or-datetime-a-time-of``: a property compared by
    ``>``, ``>=``, ``<`` or ``<=`` with a value HQ reads as neither a number, a date nor a datetime
    (``comparison.py::case_property_range_query``); a date-time metadata property is the next row's. Read
    on the operator's use, over the comparisons of its string that use it."""
    comparisons = _comparisons(use)
    if comparisons is None:
        return None
    op = use.key.split(":", 1)[1]
    metadata = _datetime_metadata(manifest)
    verdicts = [
        _typed_value(right, manifest)
        for cmp, operator, left, right in comparisons
        if operator == op and left.startswith("step:") and left.split(":", 1)[1] not in metadata
    ]
    if any(verdict is False for verdict in verdicts):
        return True
    return None if any(verdict is None for verdict in verdicts) else False


# HQ's value functions that give a date or datetime (xpath_functions/value_functions.py, XPATH_VALUE_FUNCTIONS).
DATE_FUNCTIONS = frozenset(
    f"function:{name}" for name in ("date", "date-add", "datetime", "datetime-add", "now", "today")
)


def non_date_value(use, manifest):
    """``case-search/date-opened-closed-on-or-last-modified-compared-with-any``: a date-time metadata property
    (``date_opened``, ``closed_on``, ``last_modified``) compared with a value HQ reads as neither a date nor a
    datetime (``comparison.py::_create_system_datetime_query``); read on the metadata's use."""
    comparisons = _comparisons(use)
    if comparisons is None:
        return None
    name = use.key.split(":", 1)[1]
    verdicts = []
    for _, _, left, right in comparisons:
        if left != f"step:{name}":
            continue
        typed = _typed_value(right, manifest)
        verdicts.append(None if typed is None else right in ("date", "datetime") or right in DATE_FUNCTIONS)
    if any(verdict is False for verdict in verdicts):
        return True
    return None if any(verdict is None for verdict in verdicts) else False


# More case list, form and media readers ---------------------------------------------------


def sort_type_index(use, manifest):
    """``menus-and-case-lists/type-index-cache-and-index-order-2``: a sort element of ``type: index``."""
    at = _json(use)
    if at is None:
        return None
    sort = at.nearest("SortElement")
    return None if sort is None else sort.get("type") == "index"


def fixture_value(use, manifest):
    """``forms-and-case-writes/form-filter-using-fixture-value``: a form filter reading ``$fixture_value``,
    as HQ's own reader finds it: by the text, which ``xpath.py::interpolate_xpath`` replaces wherever it
    stands."""
    at, form = _form(use)
    if form is None:
        return None
    return "$fixture_value" in (form.get("form_filter") or "")


def android_verified_path_without_entry(use, manifest):
    """``expressions-and-data/a-media-reference-with-no-file-on-a-slot-android-s-install``: a media reference
    with no file on a slot Android's install verification checks, in an app that turns that verification on
    (``profile.properties.cc-content-valid`` = ``no``, "Validate Multimedia",
    ``commcare-profile-settings.yml``). With the verification off no reference is in the class. With it on,
    whether a reference has its file is decided from the media the export carries beside the app, Nova's local
    archive (``proof.observe.manifest.media_facts``, read as ``_media`` reads it): a reference whose file the
    archive holds at its path is not in the class, and one whose file it lacks is; without the observation's
    readings the export does not say."""
    at = _json(use)
    if at is None:
        return None
    properties = ((at.app.doc.get("profile") or {}).get("properties")) or {}
    if properties.get("cc-content-valid") != "no":
        return False
    readings = at.app.readings
    if readings is None:
        return None
    item = at.nearest("HQMediaMapItem")
    references = at.app.doc.get("multimedia_map") or {}
    paths = [path for path, value in references.items() if item is None or value is item]
    return any(not path.startswith(MEDIA_PREFIX) or path[len(MEDIA_PREFIX) :] not in readings.media for path in paths)


def media_reference_drawn_without_entry(use, manifest):
    """``expressions-and-data/a-media-reference-with-no-file-on-a-slot-a-runtime-draws``: a media reference
    with no ``multimedia_map`` entry on a slot a runtime draws. Web Apps draws a question's label or help
    audio or video (``form_entry/multimedia.html`` and ``help_multimedia.html``: ``visible: caption_audio``,
    ``caption_video``, ``help_audio``, ``help_video``), so such a reference in an app with Web Apps
    (``cloudcare_enabled``) is in the class. Web Apps also draws a broken picture for a case list image
    column's picture with no entry: the cell's ``<img>`` has no address and, for its alternative text, what
    HQ's build writes for the value (``case_list/item.html``), a no-break space where the app gives none
    (``commcare_translations.py::dumps``), from CommCare 2.54 (``feature_support.py::supports_alt_text``), so
    such a column in an app with Web Apps at a version that writes it is in the class, and one whose
    ``build_spec`` names no version this reads is not said. Android draws every medium of a question's label or
    help, of a choice, and a case list image column's picture (``MediaLayout.showMissingMediaView``,
    ``setupStandardAudio``, ``EntityView.setupImageLayout``), and whether an app declares Android is no part of
    its export, so such a reference on Android's slots alone is not said. A reference every slot of which no
    runtime draws (a hint, a validation message, a menu's or a form's icon) stands with the INERT row, and an
    app whose every reference has its entry holds none in the class. A form's itext is placed by what its
    questions name it with (``Form.itext_references``), which the observation's readings hold."""
    at = _json(use)
    if at is None:
        return None
    mapped = set(at.app.doc.get("multimedia_map") or {})
    web_apps = bool(at.app.doc.get("cloudcare_enabled"))
    unsaid = False
    for form in at.app.forms.values():
        kinds, unplaced = form.itext_references
        for translation in form.translations:
            for text in _children(translation):
                if _local(text) != "text":
                    continue
                for value in _children(text):
                    medium = value.get("form")
                    if _local(value) != "value" or medium not in ("image", "audio", "video", "video-inline"):
                        continue
                    path = (value.text or "").strip()
                    if not path or path in mapped:
                        continue
                    held = kinds.get(text.get("id"))
                    if held is None:
                        unsaid = unsaid or unplaced
                        continue
                    if web_apps and medium in ("audio", "video") and held & {"label", "help"}:
                        return True
                    if held & {"label", "help", "choice"}:
                        unsaid = True
    spec = at.app.doc.get("build_spec")
    version = _version(spec.get("version")) if isinstance(spec, dict) and spec.get("version") else None
    for module in at.app.modules:
        details = module.get("case_details") or {}
        for screen in ("short", "long"):
            for column in (details.get(screen) or {}).get("columns") or []:
                if not isinstance(column, dict) or column.get("format") != "enum-image":
                    continue
                if any(path not in mapped for path in _media_paths(column.get("enum"))):
                    if web_apps and version is not None and version >= ALT_TEXT_FROM:
                        return True
                    unsaid = True
    return None if unsaid else False


# The CommCare version from which HQ's build writes an image column's alternative text
# (feature_support.py::supports_alt_text).
ALT_TEXT_FROM = (2, 54)


def _media_paths(value):
    """Every string under ``value`` that names a file under ``jr://file/``."""
    if isinstance(value, str):
        return [value] if value.startswith(MEDIA_PREFIX) else []
    if isinstance(value, dict):
        return [path for item in value.values() for path in _media_paths(item)]
    if isinstance(value, list):
        return [path for item in value for path in _media_paths(item)]
    return []


# Media ----------------------------------------------------------------------------

MEDIA_PREFIX = "jr://file/"


# What ``_media`` gives for an item of the app HQ made whose path HQ holds no file at: a format class takes no
# such item.
NO_FILE = object()


def _media(use):
    """What the file a ``media-class`` use's multimedia map item names is (``proof.observe.manifest.
    media_facts``): in the app HQ made, the file HQ holds at the item's path (``Readings.authored_media``), or
    ``NO_FILE`` where HQ holds none there (a starter app's template maps a path its own media list leaves out, and
    HQ's media view answers 404 for it, ``hqmedia/views.py::ViewMultimediaFile``); and in an app Nova sends, the
    file Nova's local archive carries at the reference's path. None where the readings do not say."""
    at = _json(use)
    if at is None:
        return None
    item = at.nearest("HQMediaMapItem")
    readings = at.app.readings
    if item is None or readings is None:
        return None
    references = at.app.doc.get("multimedia_map") or {}
    path = next((key for key, value in references.items() if value is item), None)
    if path is None:
        return None
    if at.app.authored:
        return readings.authored_media.get(path, NO_FILE)
    if not path.startswith(MEDIA_PREFIX):
        return None
    return readings.media.get(path[len(MEDIA_PREFIX) :])


def _video_tracks(iso):
    return [track for track in iso["tracks"] if track["handler"] == "vide"]


def tiff_heif(use, manifest):
    """``expressions-and-data/image-tiff-heif``: an image HQ classifies as TIFF or HEIF."""
    facts = _media(use)
    if facts is None or facts is NO_FILE:
        return None if facts is None else False
    return facts["mime"] in ("image/tiff", "image/heif", "image/heic", "image/heif-sequence", "image/heic-sequence")


def svg_image(use, manifest):
    """``expressions-and-data/image-svg``: an image HQ classifies as SVG, which it cannot store."""
    facts = _media(use)
    if facts is None or facts is NO_FILE:
        return None if facts is None else False
    return facts["mime"] == "image/svg+xml"


# The WAV format code of integer PCM (WAVE_FORMAT_PCM).
WAVE_FORMAT_PCM = 1


def other_wav(use, manifest):
    """``expressions-and-data/audio-wav-that-is-not-8-or-16-bit-pcm``: a WAV whose ``fmt`` chunk holds another
    codec, or PCM of another sample size, which Android does not play."""
    facts = _media(use)
    if facts is None or facts is NO_FILE:
        return None if facts is None else False
    wav = facts.get("wav")
    if "wav" not in facts:
        return False
    return wav is None or wav["format"] != WAVE_FORMAT_PCM or wav["bits"] not in (8, 16)


def audio_3gp(use, manifest):
    """``expressions-and-data/audio-3gp``: a 3GP file with no video track (``ftyp`` brand ``3g…``), which HQ
    classifies as video."""
    facts = _media(use)
    if facts is None or facts is NO_FILE:
        return None if facts is None else False
    iso = facts.get("iso")
    return iso is not None and str(iso["brand"]).startswith("3g") and not _video_tracks(iso)


def audio_m4a_other_brand(use, manifest):
    """``expressions-and-data/audio-m4a-with-another-brand-isom-mp41-mp42-dash``: an MPEG-4 file with no video
    track whose brand is ``isom``, ``mp41``, ``mp42`` or ``dash``, which HQ classifies as video."""
    facts = _media(use)
    if facts is None or facts is NO_FILE:
        return None if facts is None else False
    iso = facts.get("iso")
    return iso is not None and iso["brand"] in ("isom", "mp41", "mp42", "dash") and not _video_tracks(iso)


def av1_mov_avi_theora_h263(use, manifest):
    """``expressions-and-data/video-av1-mov-avi-ogg-theora-h-263-3gp``: an AV1 video track, a QuickTime file
    (``ftyp`` brand ``qt``), an AVI (as HQ classifies it), Theora in Ogg, or an H.263 track."""
    facts = _media(use)
    if facts is None or facts is NO_FILE:
        return None if facts is None else False
    iso = facts.get("iso")
    if iso is not None:
        codecs = {codec for track in _video_tracks(iso) for codec in track["codecs"]}
        return iso["brand"] == "qt  " or bool(codecs & {"av01", "s263", "h263"})
    if facts.get("ogg") is not None:
        return facts["ogg"]["theora"]
    return facts["mime"] in ("video/x-msvideo", "video/avi")


# Data nodes as Vellum's parser reads them ------------------------------------------


# Vellum's Question ID rule (util.js::isValidElementName, a JavaScript test whose ``\w`` is ASCII), which
# baseSpecs.js's ``nodeID`` check reads with ``meta`` in any case refused beside it.
VELLUM_ELEMENT_NAME = re.compile(r"(?!XML)[a-zA-Z][A-Za-z0-9_-]*")
# The characters JavaScript's ``.`` does not match (its LineTerminators).
JS_LINE_TERMINATORS = frozenset("\n\r\u2028\u2029")
# JavaScript's ``\s`` (the ECMAScript WhiteSpace and LineTerminator characters), which Vellum's choice value test
# reads (mugs/types/select.js: ``/\s/.test(mug.p.nodeID)``).
JS_WHITESPACE = frozenset("\t\n\v\f\r \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff") | frozenset(
    map(chr, range(0x2000, 0x200B))
)


def _data_node(use):
    """The main-instance element below the data root an instance-content use sits on, with its form; (form, None)
    for a use on any other element; (None, None) outside an XForm."""
    form, element = _form_element(use)
    if form is None:
        return None, None
    if element is form.data_root or not _under(element, form.data_root):
        return form, None
    return form, element


def _under(element, ancestor):
    while element is not None:
        if element is ancestor:
            return True
        element = element.getparent()
    return False


def _path_of(form, element):
    """A main-instance element's path, by the local names from the data root down (two siblings of one name share
    it, which ``Form.paths`` keeps for the first alone)."""
    steps = []
    while element is not None and element is not form.data_root:
        steps.append(_local(element))
        element = element.getparent()
    return "/" + "/".join([_local(form.data_root), *reversed(steps)])


def _node_name(element):
    """An element's DOM ``nodeName``, which Vellum's parser takes as its question's id (``parser.js``:
    ``el.nodeName``): its prefix and local name."""
    return f"{element.prefix}:{_local(element)}" if element.prefix else _local(element)


# The names Vellum's parser finds by bare element name at any depth, so a form holding one never opens
# (``parser.js``, and jQuery's ``parseXML``, which takes any ``parsererror`` element for its own parse failure);
# ``lib/domain/questionId.ts::FORM_SOURCE_READER_NAMES``.
NEVER_OPENED = frozenset({"instance", "bind", "parsererror"})


def _question_node(use):
    """The data node a question id use sits on, with its form: a node Vellum's parser makes a question of
    (``Form.vellum_nodes``); ``(form, None)`` for any other element, ``(None, None)`` outside an XForm."""
    form, element = _data_node(use)
    if form is None:
        return None, None
    if element is None or element not in form.vellum_nodes:
        return form, None
    return form, element


def invalid_question_id(use, manifest):
    """``questions/question-id-failing-the-grammar-or-meta-in-any-case``: a data node Vellum's parser makes a
    question of (``Form.vellum_nodes``) whose name fails Vellum's Question ID rule or is ``meta`` in any case
    (``baseSpecs.js``'s ``nodeID`` validation, ``util.js::isValidElementName``), or is ``instance``, ``bind`` or
    ``parsererror``, which HQ's form builder cannot open a form holding (``NEVER_OPENED``), as Nova's reader reads
    each question's data node (``lib/commcare/reader/xform/join.ts``'s question id rule over
    ``questionId.ts::questionIdProblem``)."""
    form, element = _data_node(use)
    if form is None:
        return None
    if element is None:
        return False
    name = _node_name(element)
    if name in NEVER_OPENED and any(
        holder.get(f"{{{VELLUM}}}role") == "SaveToCase" for holder in element.iterancestors()
    ):
        return True
    if element not in form.vellum_nodes:
        return False
    return VELLUM_ELEMENT_NAME.fullmatch(name) is None or name.lower() == "meta" or name in NEVER_OPENED


def _hq_primary_case(form):
    """Whether HQ appends its own primary case block (XForm._create_casexml).
    A project's registry support is an external fact, so a potential registry
    load cannot establish an HQ build collision from the form alone."""
    if form.app_form is None:
        return None
    app, stored = form.app_form
    if (stored.get("doc_type") or "Form") != "Form":
        return False
    actions = _actions(stored)
    requires = _requires(stored)
    opens = requires != "case" and _active(actions.get("open_case"))
    if opens:
        return True
    module = app.module_of(stored) or {}
    if requires == "none" or _multi_select(module):
        return False
    search = module.get("search_config") or {}
    if _offers_search(module) and search.get("data_registry") and search.get("data_registry_workflow") == "load_case":
        return None
    return (any(_active(actions.get(name)) for name in ("update_case", "close_case", "usercase_update"))
            or any((actions.get(name) or {}).get("preload") for name in ("case_preload", "usercase_preload", "load_from_form"))
            or any(_active(subcase) for subcase in _subcases(stored)))


def _hq_case_collision(form, node):
    return (node.getparent() is form.data_root and _node_name(node) == "case"
            and etree.QName(node).namespace in (etree.QName(form.data_root).namespace, CASE))


def submitted_case_answer(use, manifest):
    form, node = _data_node(use)
    if form is None:
        return None
    if node is None or _local(node).lower() != "case":
        return False
    if etree.QName(node).namespace == CASE and _local(node) == "case":
        return False
    if _hq_case_collision(form, node) and _hq_primary_case(form) is True:
        return False
    return not any(ancestor.tag == "{%s}case" % CASE for ancestor in node.iterancestors())


def ordinary_stock_answer(use, manifest):
    form, node = _data_node(use)
    if form is None:
        return None
    stock = "http://commcarehq.org/ledger/v1"
    if node is None or etree.QName(node).namespace != stock:
        return False
    return (_local(node) not in ("balance", "transfer") and node.get("{%s}role" % VELLUM) not in
            ("Balance", "Transfer", "Dispense", "Receive")
            and not any(etree.QName(a).namespace == stock or a.tag == "{%s}case" % CASE for a in node.iterancestors() if a is not form.data_root))


def unsupported_question_lock(use, manifest):
    at = use.at
    if at is None or not hasattr(at, "attribute") or at.attribute is None:
        return None
    if at.attribute != "{http://commcarehq.org/xforms/vellum}lock":
        return False
    if at.element.get(at.attribute) != "all":
        return True
    form, node = _data_node(use)
    if form is None or node is None:
        return False
    path = _path_of(form, node)
    bind = form.bind(path)
    return bool(form.question_controls(path)) and (bind is None or bind.get(at.attribute) != "all")


def namespace_the_designer_cannot_keep(use, manifest):
    """``questions/submitted-namespace-the-form-designer-cannot-keep``: a question's data node that declares its own
    namespace, unprefixed and other than its parent's, where Vellum keeps none: an explicit empty namespace (which
    Vellum's ``parseDataTree`` loses), or one on a question with a control or children (Vellum keeps an ``xmlns``
    only for a data-only value), as Nova's reader refuses it (``lib/commcare/reader/xform/join.ts::ownNamespace``,
    ``claimNode``). A node that inherits its parent's namespace is outside the class: every question of a form
    does."""
    form, node = _question_node(use)
    if form is None:
        return None
    if node is None or not use.key.endswith("@xmlns") or node.prefix is not None:
        return False
    parent = node.getparent()
    namespace = etree.QName(node).namespace
    if parent is None or namespace == etree.QName(parent).namespace:
        return False
    return namespace in (None, "") or bool(form.question_controls(_path_of(form, node))) or len(node) > 0


def sibling_with_one_name(use, manifest):
    """``questions/two-sibling-data-nodes-with-one-name``: a data node of the main instance beside another of the
    same name, so both answers share one submission path. A repeat's rows share their path by design (a body
    ``<repeat>``'s nodeset, or a ``jr:template``), and are outside the class."""
    form, element = _data_node(use)
    if form is None:
        return None
    if element is None:
        return False
    same = [sibling for sibling in _children(element.getparent()) if sibling.tag == element.tag]
    if len(same) < 2:
        return False
    if _path_of(form, element) in form.repeat_paths:
        return False
    return not any(sibling.get(f"{{{JAVAROSA}}}template") is not None for sibling in same)


def nova_scaffolding_part(use, manifest):
    """The part of a REFUSED class a data node's use is: a node Nova generates, by its name with its minted part
    ``*`` (``compare.names.nova_name``: ``nova_operations``, ``nova_guard_*``, and the ``__nova_operations`` and
    ``__nova_guard_*`` the retained controls hold), which Nova emits whatever a person authors, apart from a node
    a person named; None for the latter, and where the use is on no data node. A person's node named like a
    generated family is read as that family."""
    _, element = _data_node(use)
    if element is None:
        return None
    return nova_name(_node_name(element))


def hidden_value_with_children(use, manifest):
    """``questions/hidden-value-with-children``: a data node Vellum's parser keeps a Hidden Value (its
    ``DataBindOnly`` mug: no data-node role it supports and no body control naming it, ``parser.js``) that holds
    element children, which that mug cannot hold (``validChildTypes`` is empty). HQ's question reader lists only
    leaves as hidden values (``xform.py::XForm._get_leaf_data_nodes``), so the class is read on the data node."""
    form, element = _data_node(use)
    if form is None:
        return None
    if element is None or form.vellum_nodes.get(element, "") is not None or not _children(element):
        return False
    return not form.question_controls(_path_of(form, element))


def _relative_read(tree, context):
    """The node a relative location path with no predicate names from ``context``, its structure as HQ's XPath
    grammar reads it (the observation's ``trees``), or None for any other expression."""
    if not isinstance(tree, list) or tree[:2] != ["path", "relative"] or tree[3]:
        return None
    return _resolved(context, tree[4])


def _call_of(tree, name, arity):
    """A call's arguments, where ``tree`` is a call of ``name`` with ``arity`` arguments, else None."""
    if isinstance(tree, list) and tree[:2] == ["call", name] and len(tree[2]) == arity:
        return tree[2]
    return None


def _row_id_choice(tree, place, count, ids, context, *, whole):
    """Whether ``tree`` is ``if(<place> < <count>, selected-at(<ids>, <place>), '')``, the choice of a row's id a
    count placement writes: its count and ids read from ``context`` as the nodes ``count`` and ``ids``, the count as
    it stands or, where it is not ``whole``, through ``int()``, and its place one expression twice, which ``place``
    tells is the row's."""
    branches = _call_of(tree, "if", 3)
    if branches is None or branches[2] != ["text", ""]:
        return False
    test, chosen = branches[0], _call_of(branches[1], "selected-at", 2)
    if chosen is None or not isinstance(test, list) or test[:2] != ["binary", "<"] or chosen[1] != test[2]:
        return False
    bound = test[3] if whole else (_call_of(test[3], "int", 1) or [None])[0]
    return place(test[2]) and _relative_read(bound, context) == count and _relative_read(chosen[0], context) == ids


def _count_placement_row_id(form, element, path, bind, defaults):
    """Whether a Hidden Value with a calculate and a default is the id of a row of a query repeat's count placement,
    which the count repeat's own entry holds (``questions/count-repeat-whose-count-and-row-ids-come-from-one-query-a``,
    ``lib/commcare/xform/countPlacementRow.ts``): a child of a repeat's row (an element holding ``jr:template``, the
    nodeset of a body ``<repeat>`` whose ``jr:count`` names a node beside the row, its count), whose calculate is
    ``if(../<index> < ../../<count>, selected-at(../../<ids>, ../<index>), '')`` over another node of the row and a
    node beside the row, and whose one default, at ``jr-insert``, is ``if(position(..) < int(../../<count>),
    selected-at(../../<ids>, position(..)), '')``. The default and the calculate give a row one id, so no runtime
    reads a default its calculate does not give, as Nova's reader reads the row
    (``reader/xform/generated.ts::readQueryPlacement``). Each expression is read by its structure as HQ's XPath
    grammar reads it (the observation's ``trees``): None where the records hold none of one this decides by."""
    row = element.getparent()
    wrapper = row.getparent() if row is not None else None
    if wrapper is None or row is form.data_root or row.get(f"{{{JAVAROSA}}}template") is None:
        return False
    row_path, wrapper_path = form.paths.get(row), form.paths.get(wrapper)
    counted = [
        control
        for control in form.controls.get(row_path or "", [])
        if _local(control) == "repeat" and (control.get(f"{{{JAVAROSA}}}count") or "").strip()
    ]
    if row_path is None or wrapper_path is None or len(counted) != 1 or len(defaults) != 1:
        return False
    if (defaults[0].get("event") or "").split() != ["jr-insert"]:
        return False
    count_reads = _tree_reads(form, counted[0].get(f"{{{JAVAROSA}}}count"), row_path)
    if count_reads is None:
        return None
    count = count_reads[0] if len(count_reads) == 1 else None
    if count is None or count.rpartition("/")[0] != wrapper_path:
        return False
    calculate, default = form.tree(bind.get("calculate")), form.tree(defaults[0].get("value"))
    if calculate is None or default is None:
        return None
    branches = _call_of(calculate, "if", 3)
    chosen = _call_of(branches[1], "selected-at", 2) if branches is not None else None
    ids = _relative_read(chosen[0], path) if chosen is not None else None
    if ids is None or ids in (count, row_path) or ids.rpartition("/")[0] != wrapper_path:
        return False

    def row_place(tree):
        place = _relative_read(tree, path)
        return place is not None and place != path and place.rpartition("/")[0] == row_path

    def row_position(tree):
        held = _call_of(tree, "position", 1)
        return held is not None and _relative_read(held[0], path) == row_path

    return _row_id_choice(calculate, row_place, count, ids, path, whole=True) and _row_id_choice(
        default, row_position, count, ids, path, whole=False
    )


NESTING_CONTROLS = frozenset({"group", "repeat"})


def question_with_children(use, manifest):
    """``questions/a-question-other-than-a-group-or-repeat-whose-data-node-has``: a data node with element children
    that a body question control other than a group or repeat names (an input, a select, a label, an upload),
    whose mug takes no child (``mugs.js::isNestableGroup``; a select's Choice and Itemset children are
    control-only)."""
    form, element = _data_node(use)
    if form is None:
        return None
    if element is None or not _children(element):
        return False
    return any(_local(control) not in NESTING_CONTROLS for control in form.question_controls(_path_of(form, element)))


def default_data_value(use, manifest):
    """``questions/default-data-value-datavalue-instance-text``: a data node Vellum's parser makes a question of
    that holds text in the form's instance, which it reads as the question's ``dataValue`` (``parser.js``:
    ``$el.children().length ? null : $el.text()``)."""
    form, element = _data_node(use)
    if form is None:
        return None
    return _instance_text_value(form, element) and not _attachment_answer(form, element)


def _instance_text_value(form, element):
    # Core's XFormParser.getXMLDocument drops text Java String.trim() makes empty. A no-break space survives.
    return (
        element is not None and element in form.vellum_nodes and not _children(element)
        and any(ord(char) > 0x20 for text in element.itertext() for char in text)
    )


def _attachment_answer(form, element):
    return any(
        _local(control) == "upload" and control.get("mediatype") in UPLOAD_MEDIATYPES
        for control in form.question_controls(_path_of(form, element))
    )


def hand_written_case_block(use, manifest):
    """``questions/hand-written-case-block-without-vellum-role-…``: a ``<case>`` block (HQ's case namespace) in a
    form's main instance whose parent is no SaveToCase node (``vellum:role="SaveToCase"``), a root ``/data/case``
    included. The blocks HQ's build writes into a form it builds are the build's, which a local archive carries
    and the source never does."""
    form, element = _data_node(use)
    if form is None:
        return None
    if element is None or element.tag != f"{{{CASE}}}case":
        return False
    return element.getparent().get(f"{{{VELLUM}}}role") != "SaveToCase"


def attachment_in_save_to_case(use, manifest):
    """``questions/attachment-inside-a-savetocase-block``: an ``<attachment>`` element inside a SaveToCase node,
    which Vellum's SaveToCase never writes (it writes create, update, close and index, ``saveToCase.js``)."""
    form, element = _data_node(use)
    if form is None:
        return None
    if element is None or _local(element) != "attachment":
        return False
    held = form.holder(element)
    return held is not None and held[0] == "save-to-case" and held[1] is not element



def extra_save_to_case_child(use, manifest):
    """Vellum's saveToCase.js::dataChildren rebuilds four actions. The
    attachment action has a separate verdict. A property called note inside
    an update is a real write even though note beside that update is lost.
    """
    form, element = _data_node(use)
    if form is None:
        return None
    if element is None or _local(element) in {"create", "update", "close", "index", "attachment"}:
        return False
    case = element.getparent()
    return (case is not None and case.tag == f"{{{CASE}}}case" and case.getparent() is not None
            and case.getparent().get(f"{{{VELLUM}}}role") == "SaveToCase")


def reserved_save_to_case_key(use, manifest):
    """``questions/savetocase-update-key-nova-reserves-for-a-case-s-own-facts``, a positive class: a row of a
    SaveToCase node's own ``case/update`` whose name is one Nova reserves (``SAVE_TO_CASE_RESERVED_UPDATE_KEYS``),
    which HQ's form builder writes (``saveToCase.js::validatePropertyNameChars`` checks no reserved word), HQ's build
    checks no key of, and HQ's server and Core both apply as the leaf is written
    (``proof/editors/test_save_to_case_type_expression.py::test_saved_case_keys_can_hold_properties_beside_case_metadata``),
    so Nova holds it as the block's write of that name."""
    form, element = _data_node(use)
    if form is None:
        return None
    if element is None or _local(element) not in SAVE_TO_CASE_RESERVED_UPDATE_KEYS:
        return False
    update = element.getparent()
    case = update.getparent() if update is not None else None
    if update is None or update.tag != f"{{{CASE}}}update" or case is None or case.tag != f"{{{CASE}}}case":
        return False
    held = form.holder(element)
    return (
        held is not None
        and held[0] == "save-to-case"
        and case.getparent() is held[1]
        and held[1].get(f"{{{VELLUM}}}case_type") != "commcare-user"  # the worker's record's class
    )


# The children of every case Core's case database holds that Nova reads by the same element
# (``preloads.ts::CASE_CHILD_ELEMENTS``): the reserved words HQ's grammar admits only with a trailing newline.
CASE_CHILD_ELEMENTS = frozenset({"case_name", "date_opened", "last_modified"})
# A session-user field's name, which a worker-record read prints as an element
# (``lib/domain/externalUserProperty.ts::SESSION_USER_FIELD_PATTERN``).
SESSION_USER_FIELD = re.compile(r"[a-zA-Z_][-a-zA-Z0-9_]*")
# A worker property's slug (``lib/domain/users.ts::USER_PROPERTY_SLUG_PATTERN``, at most 127 characters), matched whole.
WORKER_PROPERTY_SLUG = re.compile(r"[a-zA-Z_][-a-zA-Z0-9_]{0,126}")


def worker_record_key(use, manifest):
    """``forms-and-case-writes/a-write-of-the-worker-s-record-to-a-key-no-worker-property-takes``: a key of an active
    ``usercase_update``'s ``update``, or of a load auto-selected by ``usercase``'s ``case_properties``, that HQ's
    build writes and the worker's case keeps as no property of its own (``case_property_grammar.py::
    worker_action_key_refused``), and a row of a ``commcare-user`` SaveToCase node's own ``case/update`` the same
    holds of (``worker_block_row_refused``; HQ's build checks no block's keys), except the block's ``case_type`` row
    (``worker_record_retype``)."""
    at = _json(use)
    if at is not None:
        form = at.nearest(*FORMS)
        if form is None:
            return None
        action = at.nearest("UpdateCaseAction", "LoadUpdateAction")
        if action is None:
            return False
        if action is _actions(form).get("usercase_update"):
            keys = action.get("update") if _active(action) else None
        elif _auto_selected(action) and action["auto_select"].get("mode") == "usercase":
            keys = action.get("case_properties")
        else:
            return False
        return any("/" not in key and worker_action_key_refused(key) for key in (keys or {}))
    name = _worker_block_row_name(use)
    return name if name is None or name is False else name != "case_type" and worker_block_row_refused(name)


def _worker_block_row_name(use):
    """The name of the row ``use`` is of a ``commcare-user`` SaveToCase node's own ``case/update``; False where it is
    no such row, None where the form says nothing of it."""
    form, element = _data_node(use)
    if form is None:
        return None
    if element is None:
        return False
    update = element.getparent()
    case = update.getparent() if update is not None else None
    if update is None or update.tag != f"{{{CASE}}}update" or case is None or case.tag != f"{{{CASE}}}case":
        return False
    held = form.holder(element)
    if held is None or held[0] != "save-to-case" or case.getparent() is not held[1]:
        return False
    if held[1].get(f"{{{VELLUM}}}case_type") != "commcare-user":
        return False
    return _local(element)


def worker_record_retype(use, manifest):
    """``questions/a-savetocase-retype-of-the-worker-s-record``: the ``case_type`` row of a ``commcare-user``
    SaveToCase node's own ``case/update``. HQ's next save of the mobile worker finds no ``commcare-user`` record for
    them and makes a second one (``sync_usercase.py::_get_sync_usercase_helper``)."""
    name = _worker_block_row_name(use)
    return name if name is None or name is False else name == "case_type"


def authored_meta_block(use, manifest):
    """``questions/authored-data-meta-block``: a child of the data root named ``meta`` in any case, in a source form
    (HQ's build replaces it with its own, ``xform.py::XForm._add_meta_2``)."""
    form, element = _data_node(use)
    if form is None:
        return None
    if element is None or element.getparent() is not form.data_root:
        return False
    return _local(element).lower() == "meta"


def usercase_root_question(use, manifest):
    """``questions/a-root-question-commcare-usercase-in-a-form-with-usercase``: a child of the data root named
    ``commcare_usercase`` in a basic form whose usercase update is active with a property to write, beside which
    HQ's build appends its own ``commcare_usercase`` (``xform.py::XForm._add_usercase``, run by
    ``Form.add_stuff_to_xform`` alone, over ``active_actions``). Read on a form the app JSON carries, whose form
    object says it; a form outside an app JSON does not say: None."""
    form, element = _data_node(use)
    if form is None:
        return None
    if element is None or element.getparent() is not form.data_root or _local(element) != "commcare_usercase":
        return False
    if form.app_form is None:
        return None
    _, form_json = form.app_form
    if (form_json.get("doc_type") or "Form") != "Form":
        return False
    action = _actions(form_json).get("usercase_update")
    return isinstance(action, dict) and _active(action) and bool(action.get("update"))


def _instance_element(use):
    form, element = _form_element(use)
    if form is None:
        return None, None
    if _local(element) != "instance" or element.getparent() is not form.model:
        return form, None
    return form, element


def inline_instance(use, manifest):
    """``expressions-and-data/inline-instance-content-inside-instance-no-src``: a secondary instance of the model
    (one after its main instance, with an ``id``) that names no ``src``, so its content is written inline."""
    form, element = _instance_element(use)
    if form is None:
        return None
    if element is None or element is form.model.find(f"{{{XFORMS}}}instance"):
        return False
    return element.get("src") is None


def unnamed_instances(use, manifest):
    """``expressions-and-data/more-than-one-instance-without-an-id``: an ``<instance>`` without an ``id`` after the
    form's first such instance, which Vellum refuses to open (``parser.js::_getInstances``, which finds every element
    named ``instance`` in the document, takes the first whose ``id`` is empty as the main instance and throws on a
    later one). The first is the form's main instance, which is not in the class where a later one is the model's
    own; where every later one is an element inside an instance's content (a data node named ``instance``), which
    is no use of the model's ``<instance>``, the class stands at the main instance, the one use the form makes of
    it."""
    form, element = _instance_element(use)
    if form is None:
        return None
    if element is None or element.get("id"):
        return False
    unnamed = [other for other in form.named_instance_elements if not other.get("id")]
    if len(unnamed) < 2:
        return False
    if element is not unnamed[0]:
        return True
    return not any(other.getparent() is form.model for other in unnamed[1:])


def supply_point_datum(use, manifest):
    """``expressions-and-data/session-data-supply-point-id-anywhere-except-…``: an expression reading the session's
    ``data/supply_point_id``, anywhere but in an advanced form one of whose computed datums has that id
    (``_supply_point_read``)."""
    reads, computed = _supply_point_read(use, manifest)
    return reads if not reads else (None if computed is None else not computed)


def _supply_point_read(use, manifest):
    """Whether an expression reads the session's ``data/supply_point_id``, and where it does, whether it stands in an
    advanced form one of whose computed datums has that id (``AdvancedForm.arbitrary_datums``); None where this does
    not say. Read from Core's parse of the expression (its instance paths through the session's instance,
    ``instance-source:session``). A suite does not say which form its expressions belong to: None there. An app JSON
    slot does: a form's display condition and its links are the form's, and a menu's display condition and its case
    list's filter and columns are no form's."""
    document, text, sessions = _session_reads(use, manifest)
    if document is None:
        return None, None
    parsed = document.parsed(text)
    if parsed is None or "error" in parsed:
        return None, None
    if not any(
        path["instance"] in sessions and path["steps"][:3] == ["session", "data", "supply_point_id"]
        for path in parsed["instancePaths"]
    ):
        return False, None
    if isinstance(use.at, JsonAt):
        form_json = use.at.nearest(*FORMS)
        if form_json is None:
            return True, False
    elif document.kind != "xform" or document.app_form is None:
        return True, None
    else:
        _, form_json = document.app_form
    datums = form_json.get("arbitrary_datums") or []
    return True, (
        form_json.get("doc_type") == "AdvancedForm"
        and any(isinstance(datum, dict) and datum.get("datum_id") == "supply_point_id" for datum in datums)
    )


# The session data paths with an item of their own, or a class of their own under ``session/data/*``.
_OWN_SESSION_DATA = frozenset({"stringquery", "fingerprintquery", "supply_point_id"})


def _session_ids(holder):
    """The ids a ``<session>``'s children write into the session's data, in order: a datum's or an instance
    datum's ``id``, a query's ``storage-instance`` (``SessionDatumParser``), each with its element."""
    session = next((child for child in _children(holder) if _local(child) == "session"), None)
    found = []
    for child in _children(session) if session is not None else ():
        datum_id = child.get("storage-instance") if _local(child) == "query" else child.get("id")
        if datum_id:
            found.append((datum_id, child))
    return found


def _entries_under(root, menu_id):
    """Each ``<entry>`` or ``<remote-request>`` a command of a menu with ``menu_id`` names: the entries Core
    asks the common datums of once that menu is chosen (``CommCareSession.getEntriesForCommand``)."""
    commands = {
        command.get("id")
        for menu in _children(root)
        if _local(menu) == "menu" and menu.get("id") == menu_id
        for command in _children(menu)
        if _local(command) == "command"
    }
    return [
        holder
        for holder in _children(root)
        if _local(holder) in ("entry", "remote-request")
        and any(_local(child) == "command" and child.get("id") in commands for child in _children(holder))
    ]


def _suite_supplied(document, element, sessions=frozenset()):
    """The session data ids set where a suite element's expressions run, or None where the suite does not say:
    inside an entry or a remote request, the ids its session writes (in a datum, only those before it), and inside
    a remote request also the ids the frame holds wherever its command is launched (``_launch_frames``); inside an
    entry also the ids every launch of it holds before its own session runs (``_entry_launched``); inside an
    entry's stack operation whose ``if`` holds a session value equal to a literal (``return_to = 'm1'``), also the
    ids every launch of the entry that sets that value holds (``_conditioned_supplied``); inside a menu, the ids
    every entry of the menu it shows in shares first (a menu's own condition shows it in its ``root``'s list, a
    command's in its own menu's); inside a detail, the ids written before each datum that shows it (through the
    datum, for a detail that stays on screen while the form runs), every such datum agreeing."""
    root = document.root
    chain = [element, *element.iterancestors()]
    holder = next((at for at in chain if _local(at) in ("entry", "remote-request")), None)
    if holder is not None:
        ids = _session_ids(holder)
        datum = next((at for at in chain if at.getparent() is not None and _local(at.getparent()) == "session"), None)
        if _local(holder) == "remote-request":
            launched = _agreed(frame for frame, _ in _launch_frames(root, _command_id(holder))) or []
        else:
            launched = [
                *_conditioned_supplied(document, holder, chain, sessions),
                *_entry_launched(root, holder, None if datum is None else datum.get("id")),
            ]
        if datum is None:
            return [*launched, *(datum_id for datum_id, _ in ids)]
        before = ids[: next(i for i, (_, at) in enumerate(ids) if at is datum)]
        return [*launched, *(datum_id for datum_id, _ in before)]
    menu = next((at for at in chain if _local(at) == "menu"), None)
    if menu is not None:
        shown_in = menu.get("id") if element is not menu else (menu.get("root") or "root")
        return _menu_supplied(root, shown_in)
    details = [at for at in chain if _local(at) == "detail"]
    if not details:
        return None
    return _detail_supplied(root, details[-1].get("id"))


def _menu_supplied(root, menu_id, seen=frozenset()):
    """The ids the session holds once a menu's items show; none for the root menu, and None where no entry names a
    command of the menu. A menu shows in its ``root``'s list, so the ids its ``root`` collected come first (every
    menu of the id agreeing); then, while every entry of the menu needs the same first id the session does not
    hold, Core collects that one (``CommCareSession.getNeededData``, ``getDataNeededByAllEntries`` over
    ``getFirstMissingDatum``)."""
    if menu_id == "root":
        return []
    holders = _entries_under(root, menu_id)
    if not holders or menu_id in seen:
        return None
    bases = [
        _menu_supplied(root, menu.get("root") or "root", seen | {menu_id}) or []
        for menu in _children(root)
        if _local(menu) == "menu" and menu.get("id") == menu_id
    ]
    collected = [datum_id for datum_id in bases[0] if all(datum_id in base for base in bases[1:])] if bases else []
    lists = [[datum_id for datum_id, _ in _session_ids(holder)] for holder in holders]
    while True:
        firsts = {next((datum_id for datum_id in ids if datum_id not in collected), None) for ids in lists}
        if len(firsts) != 1 or None in firsts:
            return collected
        collected.append(firsts.pop())


def _entry_launched(root, holder, datum_id):
    """The ids every launch of an entry holds before the entry's own session runs: from each menu that lists its
    command, what the session holds once that menu's ``root`` shows its items (``_menu_supplied``; the ids the
    menu then collects are the entry's own, judged where they sit in its session); from a stack or a detail's
    action that launches it, the frame the operation holds (``_launch_frames``). Inside a datum (``datum_id``), a
    launch whose frame already holds that datum never runs it, so it says nothing there. Empty where no menu lists
    the entry: the suite then does not say every way a worker reaches it."""
    command_id = _command_id(holder)
    frames = [
        _menu_supplied(root, menu.get("root") or "root") or []
        for menu in _children(root)
        if _local(menu) == "menu"
        and any(_local(child) == "command" and child.get("id") == command_id for child in _children(menu))
    ]
    if not frames:
        return []
    for frame, launch in _launch_frames(root, command_id):
        if launch is None or (datum_id is not None and datum_id in frame):
            continue
        frames.append(frame)
    return _agreed(frames) or []


def _command_id(holder):
    """The id of an entry's or a remote request's ``<command>``, or None."""
    return next((child.get("id") for child in _children(holder) if _local(child) == "command"), None)


def _literal_value(element, text):
    """Whether an element's ``value`` is the string literal ``text`` (HQ's and Nova's builds write a command's id
    and a fixed datum value as a quoted literal)."""
    value = (element.get("value") or "").strip()
    return value in (f"'{text}'", f'"{text}"')


def _agreed(frames):
    """The ids every frame holds, or None where there is none."""
    supplied = None
    for frame in frames:
        if frame is not None:
            supplied = set(frame) if supplied is None else supplied & set(frame)
    return None if supplied is None else list(supplied)


def _stack_frames(stack, command_id, start):
    """Each frame a stack's operations hold where one names ``command_id``, with that operation: a ``<create>``
    begins a frame of its own and a ``<push>`` adds to the current one (Core's ``StackOperation``), starting from
    ``start``, the ids the frame holds where the stack runs; the operation that names the command adds every
    datum it sets."""
    frame = list(start)
    for operation in _children(stack):
        kind = _local(operation)
        if kind == "create":
            frame = []
        elif kind != "push":
            continue
        steps = _children(operation)
        datums = [step.get("id") for step in steps if _local(step) == "datum" and step.get("id")]
        if any(_local(step) == "command" and _literal_value(step, command_id) for step in steps):
            yield [*frame, *datums], operation
        frame.extend(datums)


def _launch_frames(root, command_id):
    """Each frame the session holds where an entry's or a remote request's command is launched, with the stack
    operation that launches it (None from a menu): from a menu, the ids its entries share first; from a detail's
    action, the ids where the detail shows, then the action's stack; from an endpoint's or an entry's stack, the
    stack's own frame (an entry's starting from the ids its session wrote)."""
    if command_id is None:
        return
    for element in root.iter():
        if not isinstance(element.tag, str):
            continue
        kind = _local(element)
        if kind == "menu":
            if any(_local(child) == "command" and child.get("id") == command_id for child in _children(element)):
                yield _menu_supplied(root, element.get("id")), None
        elif kind == "stack":
            parent = element.getparent()
            owner = next((at for at in element.iterancestors() if _local(at) in ("detail", "endpoint", "entry")), None)
            if owner is None:
                continue
            if _local(owner) == "detail" and parent is not None and _local(parent) == "action":
                start = _detail_supplied(root, owner.get("id"))
                if start is None:
                    continue
            elif _local(owner) == "entry":
                start = [datum_id for datum_id, _ in _session_ids(owner)]
            else:
                start = []
            yield from _stack_frames(element, command_id, start)


def _conditioned_supplied(document, holder, chain, sessions):
    """The ids an entry's stack operation holds beyond the entry's own where its ``if`` holds session values equal
    to literals (CommCare HQ's case list registration frames, ``return_to = 'm1'``, ``workflow.py``): the ids every
    launch of the entry that sets each such value holds, Core evaluating the operation's children only where its
    ``if`` holds. Empty where the operation has no such condition or no launch sets it."""
    operation = next(
        (at for at in chain if at.getparent() is not None and _local(at.getparent()) == "stack" and at.get("if")),
        None,
    )
    if operation is None or not hasattr(document, "tree"):
        return []
    tree = document.tree(operation.get("if"))
    if tree is None or _holds_other(tree):
        return []
    wanted = _literal_equalities(tree, sessions)
    if not wanted:
        return []
    frames = []
    for frame, launch in _launch_frames(document.root, _command_id(holder)):
        sets = {}
        for step in _children(launch) if launch is not None else ():
            if _local(step) == "datum" and step.get("id") in wanted:
                sets[step.get("id")] = step
        if all(key in sets and _literal_value(sets[key], text) for key, text in wanted.items()):
            frames.append(frame)
    return _agreed(frames) or []


def _literal_equalities(tree, sessions):
    """The session data ids an ``and`` chain holds equal to a string literal, each with its text."""
    if tree[0] != "binary":
        return {}
    if tree[1] == "and":
        return {**_literal_equalities(tree[2], sessions), **_literal_equalities(tree[3], sessions)}
    if tree[1] != "=":
        return {}
    for side, other in ((tree[2], tree[3]), (tree[3], tree[2])):
        read = _session_data_id(side, sessions)
        if read is not None and other[0] == "text":
            return {read: other[1]}
    return {}


def _list_filter_detail(at):
    """The short detail a menu's case list filter is (``m<i>_case_short``), where an app JSON use sits on that
    filter; None for any other slot."""
    if at.key != "filter" or at.scope[-1][0] != "Detail":
        return None
    module = at.nearest(*MODULES)
    pair = (module or {}).get("case_details")
    if not isinstance(pair, dict) or pair.get("short") is not at.owner:
        return None
    m = next((index for index, held in enumerate(at.app.modules) if held is module), None)
    return None if m is None else f"m{m}_case_short"


def _nodeset_session_data(text, sessions):
    """Each id a datum's ``nodeset`` reads of the session's data, ``instance('<session>')/session/data/<id>``, read
    through Core's lexer; None where the lexer does not read the text."""
    found = xpath_tokens(text or "")
    if found is None:
        return None
    kinds = [token.kind for token in found]
    shape = ["QNAME", "LPAREN", "STR", "RPAREN", "SLASH", "QNAME", "SLASH", "QNAME", "SLASH", "QNAME"]
    read = set()
    for index in range(len(found) - len(shape) + 1):
        if kinds[index : index + len(shape)] != shape:
            continue
        names = [found[index + offset].text for offset in (0, 5, 7)]
        if names == ["instance", "session", "data"] and found[index + 2].text[1:-1] in sessions:
            read.add(found[index + 9].text)
    return read


def _filter_unsupplied(at, read, guarded, sessions):
    """``datum_not_supplied`` for a menu's case list filter. HQ's build writes the filter into the ``nodeset`` of
    each datum that selects from the list (``suite_xml/sections/entries.py::EntriesHelper.get_filter_xpath``), and
    where it aligns a child menu's datums with its parent's it renames each session read there to the id the
    parent gives the same case (``add_parent_datums``, ``_update_refs``), so the filter's reads are judged as the
    built ``nodeset`` holds them: True where it reads an id written after the datum that one of the filter's own
    unguarded reads names, False where every id it reads is written before, and None where it reads one the filter
    does not (HQ's own index test) or no suite the check reads holds such a datum."""
    detail_id = _list_filter_detail(at)
    verdicts = set()
    for suite in _app_suites(at.app):
        for holder in _children(suite.root):
            if _local(holder) not in ("entry", "remote-request"):
                continue
            ids = _session_ids(holder)
            for position, (_, datum) in enumerate(ids):
                if datum.get("detail-select") != detail_id:
                    continue
                nodeset = _nodeset_session_data(datum.get("nodeset"), sessions)
                if nodeset is None:
                    verdicts.add(None)
                    continue
                written = {datum_id for datum_id, _ in ids[:position]}
                for unsupplied in nodeset - written:
                    verdicts.add(True if unsupplied in read else False if unsupplied in guarded else None)
                verdicts.add(False)
    if True in verdicts:
        return True
    return None if None in verdicts or not verdicts else False


def _detail_supplied(root, detail_id):
    """The ids written before each datum that shows a detail (through the datum, for a detail that stays on
    screen while the form runs), every such datum agreeing; None where no datum shows it."""
    supplied = None
    for holder in _children(root):
        if _local(holder) not in ("entry", "remote-request"):
            continue
        ids = _session_ids(holder)
        for position, (_, datum) in enumerate(ids):
            shows = (datum.get("detail-select"), datum.get("detail-confirm"), datum.get("detail-persistent"))
            if detail_id not in shows:
                continue
            through = position + 1 if datum.get("detail-persistent") == detail_id else position
            here = {datum_id for datum_id, _ in ids[:through]}
            supplied = here if supplied is None else supplied & here
    return None if supplied is None else list(supplied)


def _form_supplied(form):
    """The session data ids every entry that opens a form writes: the entries of the suites the check reads beside
    it (``Form.entry_suites``) whose ``<form>`` names the form's namespace, or None where it reads none."""
    if form.xmlns is None:
        return None
    lists = [
        {datum_id for datum_id, _ in _session_ids(entry)}
        for suite in form.entry_suites
        for entry in _children(suite)
        if _local(entry) == "entry"
        and any(_local(child) == "form" and (child.text or "").strip() == form.xmlns for child in _children(entry))
    ]
    if not lists:
        return None
    return set.intersection(*lists)


def datum_not_supplied(use, manifest):
    """``expressions-and-data/session-data-datum-the-entry-does-not-supply``: an expression reading the session's
    ``data/<id>`` where nothing writes that id when it runs, so a scalar read of the missing leaf can stop the form
    (``lib/commcare/CLAUDE.md``, the binding-resolution oracle). Read from Core's parse of the expression (its
    instance paths through the session's instance, ``instance-source:session``), less the ids with an item or a
    class of their own (``stringquery``, ``fingerprintquery``, ``supply_point_id``). What is written there is the
    suite's: in a suite, the session where the element runs (``_suite_supplied``); in a form, the ids every entry
    that opens it writes, from the suites the check reads beside the form (a local archive's own, and for an app
    JSON's form each build HQ made of its upload, or the local archive Nova built of the same export where HQ
    built none), and None where it reads none. A read Core never unpacks is no read here: the path a ``count()``
    counts (Core counts an absent leaf as none), and a read on the right of an ``and`` whose left holds
    ``count(<the read>) = 1``, ``>= 1`` or ``> 0``, which Core does not evaluate where the leaf is absent (the
    ``return_to`` guard of CommCare HQ's case list registration frames, ``workflow.py``), read over the
    expression's structure as HQ's XPath grammar reads it where the records hold it."""
    document, text, sessions = _session_reads(use, manifest)
    if document is None:
        return None
    parsed = document.parsed(text)
    if parsed is None or "error" in parsed:
        return None
    read = {
        path["steps"][2]
        for path in parsed["instancePaths"]
        if path["instance"] in sessions
        and len(path["steps"]) > 2
        and path["steps"][:2] == ["session", "data"]
        and path["steps"][2] not in _OWN_SESSION_DATA
    }
    tree = document.tree(text) if read and hasattr(document, "tree") else None
    unguarded = set(read)
    if tree is not None and not _holds_other(tree):
        read &= _unpacked_session_data(tree, sessions, frozenset())
    if not read:
        return False
    if isinstance(use.at, JsonAt) and _list_filter_detail(use.at) is not None:
        return _filter_unsupplied(use.at, read, unguarded - read, sessions)
    if isinstance(use.at, JsonAt):
        supplied = _slot_supplied(use.at, sessions)
    elif document.kind == "xform":
        supplied = _form_supplied(document)
    else:
        supplied = _suite_supplied(document, use.at.element, sessions)
    if supplied is None:
        return None
    return not read <= set(supplied)


def _session_reads(use, manifest):
    """The document a use's expression sits in, its text, and the instance ids it reads the session through: those
    an XML document declares from the session's source, or, in an app JSON slot, those HQ's build declares so in
    the suite it writes (``preset_source``); (None, None, None) where the use sits on no expression."""
    at = use.at
    if isinstance(at, JsonAt):
        text = at.value if isinstance(at.value, str) else None
        parsed = at.app.parsed(text)
        if text is None or parsed is None or "error" in parsed:
            return (None, None, None) if text is None else (at.app, text, set())
        sessions = set()
        for path in parsed["instancePaths"]:
            src = preset_source(manifest, path["instance"])
            if src is not None and instance_source(manifest, src) == "instance-source:session":
                sessions.add(path["instance"])
        return at.app, text, sessions
    at = _xml(use)
    if at is None or at.attribute is None:
        return None, None, None
    document = at.document
    sessions = {
        instance_id
        for instance_id, src in document.declared_instances
        if instance_source(manifest, src) == "instance-source:session"
    }
    return document, at.element.get(at.attribute), sessions


def _app_suites(app):
    """The suites the check reads beside an app JSON's forms (``Form.entry_suites``: HQ's builds of its upload, or
    the local archive Nova built of the same export), each once, read with the app's readings."""
    seen, suites = set(), []
    for form in app.forms.values():
        for root in form.entry_suites:
            if id(root) not in seen:
                seen.add(id(root))
                suite = Runtime(root, "suite.xml")
                suite.readings = app.readings
                suites.append(suite)
    return suites


def _slot_elements(root, owner, key, m, f, forms):
    """The suite elements HQ's build writes an app JSON display condition or form link into (``_slot_supplied``)."""
    elements = [element for element in root.iter() if isinstance(element.tag, str)]
    if owner in ("FormLink", "FormDatum"):
        return [element for element in elements if _local(element) == "entry" and _command_id(element) == f"m{m}-f{f}"]
    if owner in FORMS:
        commands = {f"m{m}-f{f}"} if key == "form_filter" else set()
    else:
        own = [element for element in elements if _local(element) == "menu" and element.get("id") == f"m{m}"]
        if own:
            return own
        commands = {f"m{m}-f{index}" for index in range(forms)}
    return [
        element
        for element in elements
        if _local(element) == "command"
        and element.get("id") in commands
        and element.getparent() is not None
        and _local(element.getparent()) == "menu"
    ]


def _slot_supplied(at, sessions):
    """The session data ids set where an app JSON slot's expression runs: where the suites the check reads beside
    the app hold the element HQ's build writes the slot into (``id_strings.py``), the ids set there
    (``_suite_supplied``), every suite agreeing; None where none holds it. A menu's display condition is its
    ``<menu id="m<i>">``'s, else (a menu shown in the one above) each of its forms' commands'; a form's display
    condition is its command's, ``m<i>-f<j>``; a form link's condition and carried values run in the stack of the
    form's own entry; a case list's filter and calculated columns are its detail's, ``m<i>_case_short`` or
    ``m<i>_case_long``."""
    module = at.nearest(*MODULES, "ReportModule")
    if module is None:
        return None
    m = next((index for index, held in enumerate(at.app.modules) if held is module), None)
    form = at.nearest(*FORMS)
    f = next((index for index, held in enumerate(_forms(module)) if held is form), None)
    owner = at.scope[-1][0]
    detail = at.nearest("Detail")
    detail_id = None
    if detail is not None:
        pair = module.get("case_details") or {}
        detail_id = next(
            (f"m{m}_case_{kind}" for kind in ("short", "long") if isinstance(pair, dict) and pair.get(kind) is detail),
            None,
        )
        if detail_id is None:
            return None
    agreed = None
    for suite in _app_suites(at.app):
        if detail_id is not None:
            supplied = _detail_supplied(suite.root, detail_id)
        else:
            elements = _slot_elements(suite.root, owner, at.key, m, f, len(_forms(module)))
            supplied = _agreed(_suite_supplied(suite, element, sessions) for element in elements)
        if supplied is not None:
            agreed = set(supplied) if agreed is None else agreed & set(supplied)
    return None if agreed is None else list(agreed)


def _holds_other(tree):
    """Whether an expression's structure holds a part HQ's grammar gives no structure of (``["other", ...]``)."""
    kind = tree[0]
    if kind == "other":
        return True
    if kind == "path":
        return any(_holds_other(predicate) for predicate in tree[3])
    if kind == "call":
        return any(_holds_other(argument) for argument in tree[2])
    if kind == "binary":
        return _holds_other(tree[2]) or _holds_other(tree[3])
    if kind == "negative":
        return _holds_other(tree[1])
    return False


def _session_data_id(path, sessions):
    """The id a location path reads of the session's ``data/<id>`` with no predicate on it, or None."""
    if path[0] != "path" or not path[1].startswith("instance:") or path[1][len("instance:") :] not in sessions:
        return None
    steps = path[4]
    if len(steps) != 3 or [step[1] for step in steps[:2]] != ["session", "data"]:
        return None
    if any(step[0] != "child" or step[2] for step in steps):
        return None
    return steps[2][1]


def _present_by_guard(tree, sessions):
    """The session data ids a condition, where true, holds present: ``count(<the read>) = 1``, ``>= 1`` or
    ``> 0``, and each conjunct's of an ``and``."""
    if tree[0] != "binary":
        return frozenset()
    if tree[1] == "and":
        return _present_by_guard(tree[2], sessions) | _present_by_guard(tree[3], sessions)
    left, right = tree[2], tree[3]
    counted = (
        _session_data_id(left[2][0], sessions)
        if left[0] == "call" and left[1] == "count" and len(left[2]) == 1
        else None
    )
    if counted is None or right[0] != "number":
        return frozenset()
    holds = (tree[1] in ("=", ">=") and float(right[1]) == 1) or (tree[1] == ">" and float(right[1]) == 0)
    return frozenset({counted}) if holds else frozenset()


def _unpacked_session_data(tree, sessions, present):
    """The session data ids an expression's structure reads by value, less those ``present`` holds: every
    ``data/<id>`` path but the one a ``count()`` counts (its predicates are read), and on the right of an ``and``
    less the ids its left holds present where true (``_present_by_guard``)."""
    kind = tree[0]
    if kind == "path":
        found = set()
        for predicate in tree[3]:
            found |= _unpacked_session_data(predicate, sessions, present)
        read = _session_data_id(tree, sessions)
        if read is None and tree[1].startswith("instance:") and tree[1][len("instance:") :] in sessions:
            steps = tree[4]
            if len(steps) > 2 and [step[1] for step in steps[:2]] == ["session", "data"]:
                read = steps[2][1]
        if read is not None and read not in present:
            found.add(read)
        return found
    if kind == "call":
        found = set()
        for argument in tree[2]:
            if tree[1] == "count" and argument[0] == "path":
                for predicate in argument[3]:
                    found |= _unpacked_session_data(predicate, sessions, present)
            else:
                found |= _unpacked_session_data(argument, sessions, present)
        return found
    if kind == "binary":
        left = _unpacked_session_data(tree[2], sessions, present)
        if tree[1] == "and":
            present = present | _present_by_guard(tree[2], sessions)
        return left | _unpacked_session_data(tree[3], sessions, present)
    if kind == "negative":
        return _unpacked_session_data(tree[1], sessions, present)
    return set()


def var_in_form(use, manifest):
    """``expressions-and-data/var-in-a-form-expression``: a variable reference (``$name``) in an XForm's
    expression, where no variable is defined (form contexts define none, so it reads blank). A suite's are the
    variables HQ's build declares there, outside the class, and so are an app JSON slot's, which HQ's build writes
    into the suite (a menu's or a command's condition, a detail, a stack operation)."""
    if isinstance(use.at, JsonAt):
        return False
    at = _xml(use)
    if at is None:
        return None
    return at.document.kind == "xform"


def _expression_at(use):
    """The document a use's expression sits in and the expression's text: an XML attribute's value, or an app
    JSON slot's; (document, None) where the use sits on no text, (None, None) where it sits on no document."""
    at = use.at
    if isinstance(at, XmlAt):
        return at.document, at.element.get(at.attribute) if at.attribute is not None else None
    if isinstance(at, JsonAt):
        return at.app, at.value if isinstance(at.value, str) else None
    return None, None


def case_named_by_its_slug(use, manifest):
    """``expressions-and-data/case-module-slug-unrelated-parent-select-case``: a ``#case`` that names the case of
    a menu by its slug (``#case:<module-slug>/…``, what "Other" parent selection writes,
    ``app_schemas/session_schema.py::get_session_schema``). In a slot HQ's build interpolates, its text replacement
    of ``#case`` (``xpath.py::interpolate_xpath``) leaves the ``:<slug>`` after the case's path, so the slot's text
    says which it is; the bare shorthand is the case its own menu chose, outside the class. A ``#case`` read
    anywhere else is not read here."""
    at = use.at
    if not isinstance(at, JsonAt) or not isinstance(at.value, str):
        return None
    return "#case:" in at.value


def here_in_form(use, manifest):
    """``expressions-and-data/here-in-a-form``: ``here()`` in an XForm's expression, which no function handler of a
    form's evaluation context answers ("cannot handle function 'here'"). A suite's and an app JSON's expressions (a
    case list's columns, sorts and filters, a menu's or form's display condition, a form link) are evaluated
    outside a form."""
    document, _ = _expression_at(use)
    if document is None:
        return None
    return document.kind == "xform"


def window_width_in_form_logic(use, manifest):
    """``expressions-and-data/session-context-window-width-in-form-logic``: a read of the session's
    ``context/window_width`` in an XForm's expression. HQ's Web Apps client sends the width only with a
    menu request (``formplayer/menus/api.js``), never with a form request
    (``form_entry/web_form_session.js``), and Formplayer runs every calculate again on each form
    request, which throws on a ``FormDef`` it deserializes afresh from the session's stored
    definition after a miss of ``FormDefinitionService.getFormDefWithCache``, since ``XPathPathExpr``
    does not serialize ``templatePathChecked``; Android never sets it. A suite's and an app JSON's
    expressions (case lists, details, display conditions, search values) are evaluated on a menu
    request, outside the class."""
    document, _ = _expression_at(use)
    if document is None:
        return None
    return document.kind == "xform"


def choice_name_on_lookup(use, manifest):
    """``expressions-and-data/jr-choice-name-on-a-lookup-itemset-select``: a ``jr:choice-name(value, 'path')`` call in
    an XForm's expression whose question (its second argument's value, which Core's handler reads as a reference,
    ``FormDef``'s ``jr:choice-name`` handler, ``findQuestionByRef``) is a select whose choices an ``<itemset>``
    gives, which the handler cannot list. Read over the call's structure as HQ's XPath grammar reads it; a call whose
    question is no string is not placed here. A suite's or an app JSON's call is evaluated outside a form, where the
    handler is not."""
    document, text = _expression_at(use)
    if document is None or text is None:
        return None
    if document.kind != "xform":
        return False
    tree = document.tree(text)
    if tree is None:
        return None
    unsure = False
    for arguments in _calls(tree, "jr:choice-name"):
        if len(arguments) != 2:
            continue  # Core's handler takes two
        if arguments[1][0] != "text":
            unsure = True
            continue
        for control in document.question_controls(arguments[1][1]):
            if _local(control) in SELECTS and control.find(f"{{{XFORMS}}}itemset") is not None:
                return True
    return None if unsure else False


def other_bind_id(use, manifest):
    """``questions/any-other-bind-id-named-by-a-control-s-bind``: a control's ``bind`` naming a bind (Core reads the
    control's node as that bind's nodeset, whatever ``ref`` or ``nodeset`` it also holds: ``_core_control_path``)
    whose id does not read as that node's path the way the form builder reads a ``bind``: from the data root where a
    question stands there, else from its parent control's node (``parser.js::getPathFromControlElement``,
    ``processPath``). Nova holds a control's ``bind`` only in that spelling, as its reader does
    (``xform/body.ts``, ``bindIdPath``). Read on the control's ``bind`` and on the bind's ``id`` alike, a bind no
    control names being outside the class; an id that names no bind is the bar's (Core refuses the form)."""
    form, element = _form_element(use)
    if form is None:
        return None
    if _local(element) == "bind" and element.getparent() is form.model:
        bind_id = element.get("id")
        controls = [control for control in form.body_elements if bind_id and control.get("bind") == bind_id]
    else:
        controls = [element] if element.get("bind") is not None and element in form.body_elements else []
    verdicts = {_bind_read_otherwise(form, control) for control in controls}
    if True in verdicts:
        return True
    return None if None in verdicts else False


def _bind_read_otherwise(form, control):
    """Whether a control's ``bind`` id reads as another node than the one Core binds it to (``other_bind_id``):
    True, False, or None where the bind's nodeset names no node here."""
    bind = form.binds_by_id.get(control.get("bind"))
    if bind is None:
        return False
    target = form.node(bind.get("nodeset"))
    if target is None:
        return None
    bind_id = control.get("bind")
    root = f"/{_local(form.data_root)}"
    read = form.node(bind_id if bind_id.startswith("/") else f"{root}/{bind_id}")
    if read is None:
        parent = control.getparent()
        while parent is not None and parent is not form.body and not form.control_path(parent):
            parent = parent.getparent()
        base = form.control_path(parent) if parent is not None and parent is not form.body else root
        read = form.node(f"{base}/{bind_id}")
    return read is not target


def referenced_unrecognized_source(use, manifest):
    """``expressions-and-data/declared-and-referenced-instance-with-an-unrecognized-src``: an instance whose ``src``
    no branch of ``CommCareInstanceInitializer.generateRoot`` takes (``instance_source``: ``(none)``), so it loads
    as ``ConcreteInstanceRoot.NULL``, that an expression of its document reads (Core's parse of an attribute value
    holds a path from ``instance('<its id>')``), where every read throws. An expression whose parse the records do
    not hold, or that calls ``instance()`` other than as a path's root (whose argument the parse does not list),
    leaves it open."""
    at = _xml(use)
    if at is None:
        return None
    element, document = at.element, at.document
    if _local(element) != "instance" or element.get("src") is None:
        return False
    if instance_source(manifest, element.get("src")) != "instance-source:(none)" or not element.get("id"):
        return False
    return _reads_declared_instance(document, element.get("id"))


def ledger_read(use, manifest):
    """HQ's ledger scheme, or a read of a declaration Core initializes as the ledger database. Its source
    may have a different spelling, including a lookup tag containing ledgerdb (generateRoot checks the
    ledger before fixtures). An unread declaration is inert."""
    if use.key == "instance-scheme:ledgerdb":
        return True
    at = _xml(use)
    if at is None or not at.element.get("id"):
        return None
    return _reads_declared_instance(at.document, at.element.get("id"))


def _reads_declared_instance(document, instance_id):
    """Whether Core's parsed expressions read this id, or None where the record cannot settle a read."""
    if document.readings is None:
        return None
    unsure = False
    for other in document.root.iter():
        if not isinstance(other.tag, str):
            continue
        for value in other.attrib.values():
            if not value.strip():
                continue
            parsed = document.parsed(value)
            if parsed is None:
                unsure = True
                continue
            if "error" in parsed:
                continue
            if any(path["instance"] == instance_id for path in parsed["instancePaths"]):
                return True
            unsure = unsure or "instance" in parsed["functions"]
    return None if unsure else False


def _big_image(kind):
    """``questions/label-big-image``, ``questions/choice-big-image``: a text's ``big-image`` value where a question's
    reference names that text as a label (``kind``: ``label``) or as a choice's label (``choice``), each reference
    read as Vellum's ``getITextID`` reads it (``Form.itext_references``)."""

    def reader(use, manifest):
        form, value = _itext_value(use)
        if form is None:
            return None
        if value is None or value.get("form") != "big-image":
            return False
        kinds, unplaced = form.itext_references
        if kind in kinds.get(value.getparent().get("id"), ()):
            return True
        return None if unplaced else False

    return reader


def parent_after_named_step(use, manifest):
    """``expressions-and-data/after-a-named-step-data-a-b``: a location path with a parent step where Core's
    ``XPathPathExpr.getReference`` allows none: in a path from the document's root or from ``instance()``, or after
    a step by name (a child by name or ``*``, an attribute by name), so the reference cannot be built (Core's parse
    of a bind refuses it; an output or setvalue fails as it runs). Read over the expression's structure as HQ's
    XPath parser reads it (the observation's ``trees``); a path Core refuses at an earlier step (another axis or
    node test, a filter, a root other than ``instance()`` and ``current()``) is refused for that, outside the
    class."""
    document, text = _expression_at(use)
    if document is None or text is None:
        return None
    tree = document.tree(text)
    if tree is None:
        return None
    return any(_parent_after_name(path) for path in _paths(tree))


def _parent_after_name(path):
    """Whether a location path holds a parent step where ``getReference`` allows none (``parent_after_named_step``)."""
    root = path[1]
    if root in ("relative", "call:current"):
        allowed = True
    elif root == "absolute" or root.startswith("instance:"):
        allowed = False
    else:
        return False
    for axis, test, _ in path[4]:
        if axis in ("parent", "self"):
            if test != "node()":
                return False
            if axis == "parent" and not allowed:
                return True
        elif axis == "child" and not test.endswith(")") and (test == "*" or not test.endswith(":*")):
            allowed = False
        elif axis == "attribute" and test != "*" and not test.endswith((")", ":*")):
            allowed = False
        else:
            return False
    return False


# The calls Core builds whose value is a number, a date or a truth value whatever their arguments
# (``ASTNodeFunctionCall.buildFuncExpr``'s table, each class's ``evalBody`` giving a Double, a Date or a Boolean), and
# ``uuid``, whose hexadecimal text holds no ``:``; ``if`` and ``coalesce`` give one of their arguments' values.
NON_TIME_CALLS = frozenset(
    {
        "count",
        "sum",
        "number",
        "int",
        "double",
        "round",
        "floor",
        "ceiling",
        "abs",
        "pow",
        "log",
        "log10",
        "exp",
        "sqrt",
        "sin",
        "cos",
        "tan",
        "asin",
        "acos",
        "atan",
        "atan2",
        "pi",
        "min",
        "max",
        "random",
        "string-length",
        "position",
        "count-selected",
        "index-of",
        "distance",
        "true",
        "false",
        "not",
        "boolean",
        "boolean-from-string",
        "selected",
        "is-selected",
        "regex",
        "contains",
        "starts-with",
        "ends-with",
        "checklist",
        "weighted-checklist",
        "is-point-inside-polygon",
        "today",
        "now",
        "date",
        "uuid",
    }
)


# The case's system dates, which a suite's case list expression reads by name off the case node, never a time of
# day: Core's casedb holds ``date_opened`` and ``last_modified`` as ``DateData``
# (``CaseChildElement``'s case node), and ``closed_on``, HQ's third system datetime
# (``corehq/apps/case_search/const.py::INDEXED_METADATA_BY_KEY``), is no child Core builds there, so it reads blank.
SYSTEM_DATE_NAMES = frozenset({"date_opened", "closed_on", "last_modified"})


def time_operand(use, manifest):
    """``expressions-and-data/or-with-a-time-on-either-side-a-time-answer-property-or-string``: a relational
    comparison (``<``, ``<=``, ``>``, ``>=``: Core's ``XPathCmpExpr``) with a time on either side, which Core
    compares as a number, a string holding ``:`` being NaN (``FunctionUtils.toNumeric``). Each side is read over the
    expression's structure as HQ's XPath grammar reads it (``_time_kind``); a side whose value this does not read (a
    case property whose type or case context is unknown, a lookup table's field, a value only the run time knows)
    leaves it open. A case list's filter and calculated columns in an app JSON are read on each row, a case of its
    menu's type (``_list_case_type``)."""
    document, text = _expression_at(use)
    if document is None or text is None:
        return None
    tree = document.tree(text)
    if tree is None:
        return None
    return _time_operand_of(use, manifest, document, _relational(tree, _list_case_type(use)))


def _time_operand_of(use, manifest, document, comparisons):
    """Classify the sides in both the observed parse and the retained source's own HQ parse."""
    context = _context_path(use)
    verdicts = set()
    for node, case_type, in_predicate in comparisons:
        verdicts |= {
            _time_kind(manifest, document, side, context, frozenset(), case_type, in_predicate) for side in node[2:]
        }
    if True in verdicts:
        return True
    return None if None in verdicts else False


def _list_case_type(use):
    """The case type an app JSON case list's filter or calculated column reads its relative paths on: the case
    list's menu's, each row of the list being a case of it (HQ's build writes the filter into the datum's
    ``nodeset`` predicate over ``casedb/case[@case_type=…]`` and a column into its detail's ``xpath``); None for
    any other use."""
    at = use.at
    if not isinstance(at, JsonAt) or at.nearest("Detail") is None:
        return None
    module = at.nearest(*MODULES)
    pair = (module or {}).get("case_details")
    detail = at.nearest("Detail")
    if not isinstance(pair, dict) or not any(pair.get(kind) is detail for kind in ("short", "long")):
        return None
    case_type = module.get("case_type")
    return case_type if isinstance(case_type, str) and case_type else None


def _relational(tree, case_type=None, in_predicate=False):
    """Each relational comparison, and the case type a sibling predicate names where it is evaluated.

    A nested path establishes its own predicate context; an outer case's type never types a child node or a
    different instance's properties. Nor can a predicate-relative read borrow a form bind's context:
    Core's ``EvaluationContext.expandReference`` rescopes it to the candidate node. The observation records
    the instance argument before the step predicates.
    """
    kind = tree[0]
    if kind == "binary":
        if tree[1] in ("<", "<=", ">", ">="):
            yield tree, case_type, in_predicate
        yield from _relational(tree[2], case_type, in_predicate)
        yield from _relational(tree[3], case_type, in_predicate)
    elif kind == "negative":
        yield from _relational(tree[1], case_type, in_predicate)
    elif kind == "call":
        for argument in tree[2]:
            yield from _relational(argument, case_type, in_predicate)
    elif kind == "path":
        scoped, first, end = _case_predicate_scope(tree)
        for index, predicate in enumerate(tree[3]):
            yield from _relational(predicate, scoped if first <= index < end else None, True)


def _case_predicate_scope(tree):
    """The type and predicate span of ``instance('casedb')/casedb/case[@case_type = '<type>'][...]``.

    Read only this named case step and a direct equality among its siblings. A filter on a whole path has a
    different predicate order in the observation's tree, and is left open, as are types named under and/or.
    """
    steps, predicates = tree[4], tree[3]
    if (
        tree[1] != "instance:casedb"
        or len(steps) < 2
        or list(steps[0]) != ["child", "casedb", 0]
        or list(steps[1][:2]) != ["child", "case"]
        or any(axis == "filter" for axis, _, _ in steps)
        or not predicates
        or list(predicates[0]) != ["text", "casedb"]
        or len(predicates) != 1 + sum(count for _, _, count in steps)
    ):
        return None, 0, 0
    first, end = 1, 1 + steps[1][2]
    names = set()
    for predicate in predicates[first:end]:
        if predicate[:2] != ["binary", "="]:
            continue
        for path, literal in (predicate[2:], reversed(predicate[2:])):
            if _bare_read(path, "attribute") == "case_type" and literal[0] == "text":
                names.add(literal[1])
    return next(iter(names)) if len(names) == 1 else None, first, end


def _context_path(use):
    """The path of the node a bind's expression is evaluated at (its nodeset's node), or None."""
    at = use.at
    if not isinstance(at, XmlAt) or at.document.kind != "xform" or _local(at.element) != "bind":
        return None
    form = at.document
    return _node_path(form, form.node(at.element.get("nodeset")))


# A string literal's text that spells an ISO date and time, as Nova's typed-literal rule reads one
# (``lib/domain/expression/ruleSets.ts::literalShape``, ``ISO_DATETIME_SHAPE``): a literal's value, never XPath.
ISO_DATETIME_LITERAL = re.compile(
    r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?", re.ASCII
)


def _time_kind(manifest, document, tree, context, seen, case_type=None, in_predicate=False):
    """Whether a value is a time as a comparison reads it: True for a string holding ``:`` that is no ISO date and
    time (``ISO_DATETIME_LITERAL``, including long fractions in a quoted timestamp) or a form node whose
    bind type is ``xsd:time`` (or whose calculate gives a time), False for a number, a date, a date and time, a
    truth value or another answer, None where this does not read it. A case predicate reads the same
    ``CaseChildElement`` properties in a form and a suite; its explicit case type and the document's catalog place
    a custom property's value."""
    kind = tree[0]
    if kind == "number":
        return False
    if kind == "text":
        return ":" in tree[1] and ISO_DATETIME_LITERAL.fullmatch(tree[1]) is None
    if kind == "negative":
        return False
    if kind == "binary":
        return None if tree[1] == "|" else False  # arithmetic is a number, a comparison or and/or a truth value
    if kind == "call":
        name, arguments = tree[1], tree[2]
        if name in NON_TIME_CALLS:
            return False
        branches = (
            arguments[1:]
            if name == "if" and len(arguments) == 3
            else arguments
            if name == "coalesce"
            # Core's cond gives the value after the first condition that holds, else its last argument
            # (``XPathCondFunc.evalBody``).
            else [*arguments[1:-1:2], arguments[-1]]
            if name == "cond" and len(arguments) >= 3 and len(arguments) % 2 == 1
            else None
        )
        if not branches:
            return None
        kinds = {_time_kind(manifest, document, branch, context, seen, case_type, in_predicate) for branch in branches}
        return True if True in kinds else None if None in kinds else False
    if kind == "path" and tree[1] == "instance:commcaresession":
        # Core writes the session's drift as a whole number (``SessionInstanceBuilder.addMetadata``,
        # ``String.valueOf`` of a long) and its window width as the client gives it, the window's width in pixels
        # (Web Apps' ``menus/api.js``, ``String(window.innerWidth)``); no other session value is read here.
        return False if _session_context_read(tree) in ("drift", "window_width") else None
    if kind == "path" and document.kind == "xform" and tree[1] == "instance:casedb":
        read = _own_case_property(tree)
        if read is None:
            return None
        return _property_time_kind(document, _datum_case_type(document, read[0]), read[1])
    if kind == "path" and (document.kind == "runtime" or case_type is not None):
        if _system_date_read(tree):
            return False
        property_name = _bare_read(tree, "child")
        data_type = ((document.case_types or {}).get(case_type) or {}).get(property_name)
        if data_type == "time":
            return True  # Core reads a custom property's stored text; ':' makes FunctionUtils.toNumeric return NaN
        if data_type in ("date", "datetime", "int", "decimal"):
            # Core can return NaN for stored date-time text, but it is still not a clock field.
            return False
        if document.kind == "runtime" or property_name is not None:
            return None
    if kind == "path" and document.kind == "xform":
        if tree[1] == "relative" and in_predicate:
            return None  # this reader places only the explicitly typed case step's predicate-relative reads
        if tree[1] == "absolute":
            path = _resolved("/", tree[4])
        elif tree[1] in ("relative", "call:current") and context is not None:
            path = _resolved(context, tree[4])
        else:
            return None
        return None if path is None else _time_node(manifest, document, path, seen)
    return None


def _property_time_kind(document, case_type, property_name):
    """Whether a case property of a type holds a time (``_time_kind``): by the document's catalog, None where it
    does not type the property."""
    data_type = ((document.case_types or {}).get(case_type) or {}).get(property_name) if case_type else None
    if data_type == "time":
        return True
    if data_type in ("date", "datetime", "int", "decimal"):
        return False
    return None


def _session_context_read(tree):
    """The child of the session's ``context`` a path reads, ``instance('commcaresession')/session/context/<name>``
    with no predicate, or None."""
    steps, predicates = tree[4], tree[3]
    if len(steps) != 3 or list(predicates) != [["text", "commcaresession"]]:
        return None
    if any(axis != "child" or count for axis, _, count in steps):
        return None
    if [step[1] for step in steps[:2]] != ["session", "context"]:
        return None
    return steps[2][1]


def _session_data_read(tree):
    """The id a path reads of the session's data, ``instance('commcaresession')/session/data/<id>`` with no
    predicate, or None."""
    if tree[0] != "path" or tree[1] != "instance:commcaresession":
        return None
    steps, predicates = tree[4], tree[3]
    if len(steps) != 3 or list(predicates) != [["text", "commcaresession"]]:
        return None
    if any(axis != "child" or count for axis, _, count in steps):
        return None
    if [step[1] for step in steps[:2]] != ["session", "data"]:
        return None
    return steps[2][1]


@cache
def _guarded_lookup_count(*, indexed=True):
    path = "instance('commcaresession')/session/data/fingerprintquery"
    read = f"{path}[1]" if indexed else path
    return expression_tree(f"if(count({path}) = 1, number({read}), '')")


def _contains_unguarded_lookup_count(tree):
    if not isinstance(tree, list) or tree in (_guarded_lookup_count(), _guarded_lookup_count(indexed=False)):
        return False
    if tree[:2] == ["path", "instance:commcaresession"] and any(
        step[:2] == ["child", "fingerprintquery"] for step in tree[4]
    ):
        return True
    return any(_contains_unguarded_lookup_count(child) for child in tree)


def _direct_fingerprint_survey(use, *, guarded):
    """Source facts for an ordinary Android survey that supplies no companion count."""
    at = use.at
    if not isinstance(at, XmlAt) or at.attribute != "calculate" or _local(at.element) != "bind":
        return False
    document, text = _expression_at(use)
    if text is None or not isinstance(document, Form) or document.app_form is None:
        return False
    from operator import eq, ge, gt, le, lt, ne
    from proof.checks.xpath_tree import tree as syntax_tree

    path = syntax_tree("instance('commcaresession')/session/data/fingerprintquery")

    def reads_path(node):
        if node[0] == "filter":
            return reads_path(node[1])
        return (
            node[:3] == path[:3] and len(node[3]) == len(path[3])
            and node[3][:-1] == path[3][:-1] and node[3][-1][:3] == path[3][-1][:3]
        )

    def reads_value(node):
        if node[0] == "call" and node[1] in ("string", "number") and len(node[2]) == 1:
            node, = node[2]
        return reads_path(node)

    def operand(node):
        if node[0] == "num":
            return node[1]
        if node[:2] == ("call", "count") and len(node[2]) == 1 and reads_path(node[2][0]):
            return 0
        return None

    reached = syntax_tree(text)
    if reached is None:
        return False
    skipped = None
    if reached[:2] == ("call", "if"):
        if len(reached[2]) != 3 or len((at.element.get("nodeset") or "").split("/")) != 3:
            return False
        test, yes, no = reached[2]
        operators = {"EQ": eq, "NEQ": ne, "LT": lt, "LTE": le, "GT": gt, "GTE": ge}
        compare = operators.get(test[0])
        if compare is None:
            return False
        left, right = map(operand, test[1:])
        if left is None or right is None:
            return False
        reached, skipped = (yes, no) if compare(left, right) else (no, yes)
    if guarded:
        if skipped is None or reached[0] != "str" or not reads_value(skipped):
            return False
    elif not reads_value(reached):
        return False
    if document.node(at.element.get("nodeset")) is None or _bind_controls(document, at.element):
        return False
    declarations = [src for name, src in document.declared_instances if name == "commcaresession"]
    if declarations not in ([], ["jr://instance/session"]):
        return False
    app, source = document.app_form
    menu = app.module_of(source)
    if (
        app.doc.get("cloudcare_enabled") is not False or app.doc.get("use_custom_suite") is not False
        or menu is None or app.doc.get("modules") != [menu] or menu.get("forms") != [source]
        or menu.get("doc_type") != "Module" or menu.get("module_type", "basic") != "basic"
        or menu.get("case_type", "") != "" or menu.get("root_module_id")
        or source.get("doc_type") != "Form" or source.get("form_type", "module_form") != "module_form"
        or source.get("requires", "none") != "none" or source.get("post_form_workflow", "default") != "default"
    ):
        return False
    for key in ("fixture_select", "parent_select"):
        value = menu.get(key)
        if value is not None and (not isinstance(value, dict) or value.get("active", False) is not False):
            return False
    return all(source.get(key) in (None, []) for key in (
        "form_links", "arbitrary_datums", "function_datum_endpoints",
    ))



def bare_fingerprint_query_without_supplier(use, manifest):
    """A direct read or an unguarded branch prevents the form from opening without a datum."""
    return _direct_fingerprint_survey(use, guarded=False)


def guarded_fingerprint_query_without_supplier(use, manifest):
    """A guarded read in the same topology always yields its literal fallback."""
    return _direct_fingerprint_survey(use, guarded=True)

def guarded_lookup_count_in_one_frame(use, manifest):
    """Positive evidence for a guarded count and its one built lookup frame."""
    document, text = _expression_at(use)
    if text is None:
        return None
    tree = expression_tree(text)
    if tree is None:
        return None
    if (not isinstance(document, Form) or _contains_unguarded_lookup_count(tree)
            or _opens_with_value_and_companion(document) is True):
        return False
    entries = _form_entries(document)
    if not entries:
        # An editor-only carrier can prove the guard, but not its entry frame.
        return None
    supplier_by_suite = {}
    for entry in entries:
        suite = entry.getparent()
        selected = [datum for _, datum in _session_ids(entry) if datum.get("nodeset")]
        lookup_details = {
            detail.get("id") for detail in _children(suite)
            if _local(detail) == "detail"
            and any(_local(child) == "lookup" for child in _children(detail))
        }
        suppliers = [datum.get("detail-select") for datum in selected
                     if datum.get("detail-select") in lookup_details]
        if len(suppliers) != 1:
            return False
        # HQ can use its case detail or its search copy for one menu.
        # Built IDs start m<menu index>_; an unfamiliar spelling has no alias.
        detail = suppliers[0]
        menu = re.match(r"^m[0-9]+_", detail) if detail else None
        supplier = menu.group() if menu else detail
        if suite in supplier_by_suite and supplier_by_suite[suite] != supplier:
            return False
        supplier_by_suite[suite] = supplier
    return True


def _opens_with_value_and_companion(form):
    entries = _form_entries(form)
    if not entries:
        return None
    for entry in entries:
        lookup_details = {
            detail.get("id") for detail in _children(entry.getparent())
            if _local(detail) == "detail" and any(_local(child) == "lookup" for child in _children(detail))
        }
        datums = _session_ids(entry)
        if (
            any(key == "fingerprintquery" and datum.get("function") for key, datum in datums)
            and any(datum.get("detail-select") in lookup_details for _, datum in datums)
        ):
            return True
    return False


def _reads_fingerprint_query(text):
    path = expression_tree("instance('commcaresession')/session/data/fingerprintquery")

    def reads_slot(node):
        return isinstance(node, list) and (
            (node[:2] == path[:2] and len(node[4]) == len(path[4])
             and all(left[:2] == right[:2] for left, right in zip(node[4], path[4], strict=True)))
            or any(reads_slot(child) for child in node)
        )

    return reads_slot(expression_tree(text))


def opening_value_and_ordered_lookup_counts(use, manifest):
    form, text = _expression_at(use)
    if text is None or not isinstance(form, Form):
        return None
    if not _reads_fingerprint_query(text):
        return False
    return _opens_with_value_and_companion(form)


def fingerprintquery_as_opening_value(use, manifest):
    form, text = _expression_at(use)
    if text is None or not isinstance(form, Form):
        return None
    if not _reads_fingerprint_query(text):
        return False
    entries = _form_entries(form)
    if not entries:
        return None
    return _opens_with_value_and_companion(form) is False and all(
        any(key == "fingerprintquery" and datum.get("function") for key, datum in _session_ids(entry))
        for entry in entries
    )


def _entry_frame_session_read(use):
    """Whether a use sits in a session expression Core evaluates on a form entry's frame, beside the form's own
    logic: an opening value (an advanced form's ``arbitrary_datums`` function, a suite entry's computed
    ``<datum function>``, ``CommCareSession.setComputedDatum``) or a form link (its ``xpath`` and its datums'
    ``xpath``, a suite stack operation's ``if`` and its ``<datum value>``, ``CommCareSession.finishExecuteAndPop``).
    Core builds the session instance of each from that frame (``SessionInstanceBuilder.addUserQueryData``). A form
    whose entry also computes an opening value named ``fingerprintquery`` is outside: that value joins the companion
    slot only once Core computes it."""
    at = use.at
    if isinstance(at, JsonAt):
        form = at.nearest(*FORMS)
        if form is None or any(
            isinstance(datum, dict) and datum.get("datum_id") == "fingerprintquery"
            for datum in form.get("arbitrary_datums") or ()
        ):
            return False
        if at.key == "datum_function":
            return at.nearest("ArbitraryDatum") is not None
        return at.key == "xpath" and at.nearest("FormLink") is not None
    if not isinstance(at, XmlAt) or at.attribute is None or isinstance(at.document, Form):
        return False
    element = at.element
    entry = next((each for each in element.iterancestors() if _local(each) == "entry"), None)
    if entry is None or any(
        key == "fingerprintquery" and datum.get("function") is not None for key, datum in _session_ids(entry)
    ):
        return False
    parent = element.getparent()
    if _local(element) == "datum" and at.attribute == "function":
        return parent is not None and _local(parent) == "session"
    operation = element if _local(element) in ("create", "push") else parent
    if operation is None or _local(operation) not in ("create", "push"):
        return False
    stack = operation.getparent()
    return (stack is not None and _local(stack) == "stack" and stack.getparent() is entry
            and ((element is operation and at.attribute == "if")
                 or (_local(element) == "datum" and at.attribute == "value")))


def ordered_lookup_counts(use, manifest):
    """Count the returned nodes or read a position under a proven count guard, in a form or in a session expression
    its entry evaluates on the same frame (``_entry_frame_session_read``)."""
    document, text = _expression_at(use)
    if text is None:
        return None
    tree = expression_tree(text)
    if tree is None:
        return None
    if not isinstance(document, Form):
        return _entry_frame_session_read(use) and _guarded_lookup_reads(tree)
    if (_opens_with_value_and_companion(document) is True
            or fingerprintquery_as_opening_value(use, manifest) is True
            or guarded_lookup_count_in_one_frame(use, manifest) is True):
        return False
    return _guarded_lookup_reads(tree)


def _guarded_lookup_reads(tree):
    """Whether every read of the companion counts in ``tree`` counts them, or reads a position under a count guard
    that proves it present, and ``tree`` reads them at all."""
    path = expression_tree("instance('commcaresession')/session/data/fingerprintquery")
    cardinality = ["call", "count", [path]]

    def lower_bound(condition):
        if condition[:1] != ["binary"]:
            return 0, 0
        op, left, right = condition[1:]
        if left != cardinality and right == cardinality:
            left, right = right, left
            op = {"<": ">", "<=": ">=", ">": "<", ">=": "<="}.get(op, op)
        if left != cardinality or right[:1] != ["number"] or type(right[1]) is not int:
            return 0, 0
        value = right[1]
        if op == ">":
            return value + 1, 0
        if op == ">=":
            return value, 0
        if op == "<":
            return 0, value
        if op == "<=":
            return 0, value + 1
        return (value, 0) if op == "=" else (0, 0)

    saw_lookup = False

    def lookup_predicates(node):
        if not isinstance(node, list) or node[:2] != path[:2] or len(node[4]) != len(path[4]):
            return None
        if node[4][:-1] != path[4][:-1] or node[4][-1][:2] != path[4][-1][:2]:
            return None
        return node[3][1:]

    def valid(node, at_least=0):
        nonlocal saw_lookup
        if not isinstance(node, list):
            return True
        count = _call_of(node, "count", 1)
        if count is not None:
            predicates = lookup_predicates(count[0])
            if predicates is not None:
                saw_lookup = True
                return all(valid(predicate, at_least) for predicate in predicates)
        predicates = lookup_predicates(node)
        if predicates is not None:
            saw_lookup = True
            # Core reads a missing position as empty once the base exists.
            return (at_least > 0 and len(predicates) == 1 and predicates[0][0] == "number"
                    and type(predicates[0][1]) is int and 1 <= predicates[0][1] <= 2_147_483_647)
        branch = _call_of(node, "if", 3)
        if branch is not None:
            condition, when_true, when_false = branch
            then, otherwise = lower_bound(condition)
            return (valid(condition, at_least)
                    and valid(when_true, max(at_least, then))
                    and valid(when_false, max(at_least, otherwise)))
        return all(valid(child, at_least) for child in node)

    return valid(tree) and saw_lookup


def _own_case_property(tree):
    """``instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/<id>]/<property>``, the
    read of a case a session datum names that HQ's form builder writes for ``#case/<property>``: (the datum's id,
    the property), or None for any other path."""
    steps, predicates = tree[4], tree[3]
    if (
        len(steps) != 3
        or list(steps[0]) != ["child", "casedb", 0]
        or list(steps[1]) != ["child", "case", 1]
        or steps[2][0] != "child"
        or steps[2][2]
        or len(predicates) != 2
        or list(predicates[0]) != ["text", "casedb"]
    ):
        return None
    predicate = predicates[1]
    if predicate[:2] != ["binary", "="]:
        return None
    for path, datum in (predicate[2:], reversed(predicate[2:])):
        if _bare_read(path, "attribute") == "case_id" and _session_data_read(datum) is not None:
            return _session_data_read(datum), steps[2][1]
    return None


def _datum_case_type(form, datum_id):
    """The case type the session datum ``datum_id`` selects in every entry that opens a form (``_form_entries``):
    the type its ``nodeset`` names first, ``instance('casedb')/casedb/case[@case_type='<type>']…``, read through
    Core's lexer; None where an entry selects it otherwise, or the entries disagree or hold none."""
    types = set()
    for entry in _form_entries(form):
        datums = [
            datum
            for datum in entry.iter()
            if isinstance(datum.tag, str) and _local(datum) == "datum" and datum.get("id") == datum_id
        ]
        if len(datums) != 1:
            return None
        found = xpath_tokens(datums[0].get("nodeset") or "")
        shape = [token.kind for token in found or ()][:14]
        expected = ["QNAME", "LPAREN", "STR", "RPAREN", "SLASH", "QNAME", "SLASH", "QNAME"]
        expected += ["LBRACK", "AT", "QNAME", "EQ", "STR", "RBRACK"]
        if (
            shape != expected
            or [found[index].text for index in (0, 5, 7, 10)] != ["instance", "casedb", "case", "case_type"]
            or found[2].text[1:-1] != "casedb"
        ):
            return None
        types.add(found[12].text[1:-1])
    return next(iter(types)) if len(types) == 1 else None


def _system_date_read(tree):
    """Whether a path is a bare read, by name, of one of the case's system dates (``SYSTEM_DATE_NAMES``)."""
    return _bare_read(tree, "child") in SYSTEM_DATE_NAMES


def _bare_read(tree, axis):
    """The name of a single relative child or attribute read, without a predicate, or None."""
    if tree[0] != "path" or tree[1] != "relative" or tree[3] or len(tree[4]) != 1:
        return None
    step_axis, test, predicates = tree[4][0]
    return test if step_axis == axis and not predicates else None


def _time_node(manifest, form, path, seen):
    """Whether a form node holds a time (``_time_kind``): its bind's type as Core reads it (``_core_datatypes``),
    and an untyped or text node's calculate."""
    if form.node(path) is None:
        return None
    bind = form.bind(path)
    if bind is None:
        return False  # an answer with no bind is text, no time answer
    datatypes = _core_datatypes(manifest, bind.get("type") or "string")
    if datatypes != ("DATATYPE_TEXT",):
        return "DATATYPE_TIME" in datatypes  # Core casts a value to its node's type
    if not (bind.get("calculate") or "").strip():
        return False
    tree = form.tree(bind.get("calculate"))
    if tree is None or path in seen:
        return None
    return _time_kind(manifest, form, tree, path, seen | {path})


# Choices, repeats and model iterations ------------------------------------------------


def _choice_value(item):
    """A choice's value as Vellum's parser reads it (``parser.js``: ``$cEl.children('value').text()``)."""
    return "".join("".join(value.itertext()) for value in _children(item) if _local(value) == "value")


def choice_value_refused_by_vellum(use, manifest):
    """``questions/choice-value-with-whitespace-empty-or-duplicated``: a choice's value that is empty, holds
    whitespace as JavaScript reads it, or equals another choice's of the same question (``mugs/types/select.js``:
    the Choice ``nodeID`` validation; ``presence: 'required'``)."""
    form, element = _form_element(use)
    if form is None:
        return None
    item = element.getparent()
    if _local(element) != "value" or item is None or _local(item) != "item":
        return False
    select = item.getparent()
    if select is None or _local(select) not in SELECTS:
        return False
    value = _choice_value(item)
    if not value or any(character in JS_WHITESPACE for character in value):
        return True
    return any(
        _choice_value(other) == value for other in _children(select) if _local(other) == "item" and other is not item
    )


# HQ's pattern for an instance read (``suite_xml/post_process/instances.py::instance_re``), over literal text,
# with the name widened to any run that holds no quote mark: the reading Nova refuses a choice's value and a form's
# name by (``lib/domain/hqInstanceRead.ts::instanceScanRead``). Python's ``\s`` over text is ``str.isspace``, HQ's
# own.
INSTANCE_READ = re.compile(r"""instance\(\s*['"][^'"]+['"]\s*\)""")


CONNECT_NAMESPACE = "http://commcareconnect.com/data/v1/learn"
CONNECT_ROLES = {
    "ConnectLearnModule": "module",
    "ConnectAssessment": "assessment",
    "ConnectDeliverUnit": "deliver",
    "ConnectTask": "task",
    "ConnectWorkAreaUpdate": "work_area_update",
}


def _connect_part(use):
    """Locate the particular datum read, retaining its role-bearing wrapper and the receiver's own element."""
    form, element = _form_element(use)
    if form is None or element not in form.paths:
        return None
    wrapper = element
    while wrapper is not form.data_root:
        role = wrapper.get(f"{{{VELLUM}}}role")
        if role in CONNECT_ROLES:
            own = wrapper.find(f"{{{CONNECT_NAMESPACE}}}{CONNECT_ROLES[role]}")
            return form, element, wrapper, role, own
        wrapper = wrapper.getparent()
    return None


LEARN_RECEIVER_NAMES = {"module", "assessment"}
DELIVER_RECEIVER_NAMES = {"deliver", "task", "work_area_update"}


def connect_forwarded_ancestor_name(use, manifest):
    form, element = _form_element(use)
    if form is None or element not in form.paths or not element.getchildren():
        return False
    name = _local(element)
    if name not in LEARN_RECEIVER_NAMES | DELIVER_RECEIVER_NAMES:
        return False
    if etree.QName(element).namespace == CONNECT_NAMESPACE or element.get(f"{{{VELLUM}}}role") in CONNECT_ROLES:
        return False
    if not any(etree.QName(node).namespace == CONNECT_NAMESPACE for node in element.iterdescendants() if isinstance(node.tag, str)):
        return False
    forms = form.app_form[0].forms.values() if form.app_form is not None else [form]
    roles = {
        node.get(f"{{{VELLUM}}}role")
        for other in forms
        for node in other.paths
    }
    return bool(
        (name in LEARN_RECEIVER_NAMES and roles & {"ConnectLearnModule", "ConnectAssessment"})
        or (name in DELIVER_RECEIVER_NAMES and roles & {"ConnectDeliverUnit", "ConnectTask", "ConnectWorkAreaUpdate"})
    )


def connect_id_changes(use, manifest):
    part = _connect_part(use)
    return bool(part and part[1] is part[4] and part[4].get("id") is not None and part[4].get("id") != _local(part[2]))


def connect_id_over_width(use, manifest):
    part = _connect_part(use)
    if not part or part[1] is not part[2] or part[4] is None:
        return False
    width = {"ConnectLearnModule": 50, "ConnectTask": 50, "ConnectDeliverUnit": 100}.get(part[3])
    return width is not None and len(part[4].get("id", "")) > width


def _connect_leaf(use, roles, names):
    part = _connect_part(use)
    if part and part[3] in roles and part[1].getparent() is part[4] and _local(part[1]) in names:
        return part[0], part[1]
    return None, None


def connect_inline_calculation(use, manifest):
    form, leaf = _connect_leaf(
        use, {"ConnectAssessment", "ConnectDeliverUnit"}, {"user_score", "entity_id", "entity_name", "work_area_id"}
    )
    return leaf is not None and (leaf.text or "") != ""


def connect_missing_score(use, manifest):
    form, leaf = _connect_leaf(use, {"ConnectAssessment"}, {"user_score"})
    if leaf is None or leaf.text:
        return False
    bind = form.bind(form.paths[leaf])
    return bind is None or not (bind.get("calculate") or "").strip()


def connect_estimate_outside_column(use, manifest):
    form, leaf = _connect_leaf(use, {"ConnectLearnModule"}, {"time_estimate", "name", "description"})
    if leaf is None:
        return False
    text = leaf.text or ""
    # Connect's module sync reads an empty element as None (`app_xml.py::get_element_text`) into
    # a column that is never null (`LearnModule.name`, `.description`).
    if _local(leaf) != "time_estimate":
        return text == ""
    # Vellum keeps the string, and the receiver writes a PostgreSQL nonnegative integer.
    significant = text.lstrip("0") or "0"
    return (
        not (text.isascii() and text.isdecimal())
        or len(significant) > 10
        or (len(significant) == 10 and significant > "2147483647")
    )


def connect_text_instance(use, manifest):
    form, leaf = _connect_leaf(
        use, {"ConnectLearnModule", "ConnectTask", "ConnectDeliverUnit"}, {"name", "description"}
    )
    return leaf is not None and INSTANCE_READ.search(leaf.text or "") is not None


def _connect_work_area(use):
    part = _connect_part(use)
    if not part or part[1] is not part[2] or part[3] != "ConnectWorkAreaUpdate":
        return None
    wrapper, own = part[2], part[4]
    if own is None or len(_children(wrapper)) != 1 or own.get("id") != _local(wrapper):
        return False
    fields = ["work_area_id", "status", "reason", "additional_details", "photo_evidence"]
    return [child.tag for child in _children(own)] == [f"{{{CONNECT_NAMESPACE}}}{key}" for key in fields] and all(
        not _children(child) for child in _children(own)
    )


def connect_photo_not_forwarded(use, manifest):
    return _connect_work_area(use) is True


def connect_work_area_changed_by_editor(use, manifest):
    return _connect_work_area(use) is False


def _bind_text(form, node, key):
    bind = form.bind(form.paths.get(node))
    return (bind.get(key) or "").strip() if bind is not None else ""


def _token_texts(expression):
    found = xpath_tokens(expression)
    return tuple(token.text for token in found) if found is not None else ()


def _connect_count_limit(form, count):
    # Nova materializes a literal count in a typed calculate which jr:count
    # names. A worker answer, a variable expression or a mutable setvalue
    # doesn't prove a fixed maximum for a submitted repeat.
    tokens = xpath_tokens(count) or ()
    if len(tokens) > 1 and tokens[0].kind == "SLASH":
        path = "".join(t.text for t in tokens)
        node = form.node(path)
        if node is None or isinstance(node, tuple) or form.question_controls(path):
            return 2
        bind = form.bind(path)
        if bind is None or (bind.get("type") or "").split(":")[-1] != "int":
            return 2
        if any(_held_ref(action) == path for action in form.model.iter(f"{{{XFORMS}}}setvalue")):
            return 2
        tokens = xpath_tokens(_bind_text(form, node, "calculate")) or ()
    if len(tokens) == 1 and tokens[0].kind == "NUM" and tokens[0].text.isdecimal():
        return min(2, int(tokens[0].text)) if len(tokens[0].text) < 10 else 2
    return 2


def _connect_limits(form, wrapper):
    counts = dict(form.counted_repeats)
    path = form.paths[wrapper]
    # The model iteration's named wrapper and its body's item repeat describe
    # the very same rows. Nested physical repeats still count independently.
    iterations = {form.paths[n] + "/item" for n in form.model_repeats}
    repeats = tuple(sorted((p for p in form.repeat_paths if p not in iterations and path.startswith(p + "/")), key=len))
    limits = [_connect_count_limit(form, counts.get(repeat, "")) for repeat in repeats]
    return repeats, 0 if 0 in limits else 2 if 2 in limits else 1


def _connect_top_level(tokens):
    depth = 0
    for index, token in enumerate(tokens):
        if token.kind in ("RPAREN", "RBRACK"):
            depth -= 1
        if depth == 0:
            yield index, token
        if token.kind in ("LPAREN", "LBRACK"):
            depth += 1


def _connect_ungroup(tokens):
    while tokens and tokens[0].kind == "LPAREN" and tokens[-1].kind == "RPAREN":
        if [i for i, _ in _connect_top_level(tokens)] != [0, len(tokens) - 1]:
            break
        tokens = tokens[1:-1]
    return tokens


def _connect_conjuncts(tokens):
    tokens = _connect_ungroup(tokens)
    top = list(_connect_top_level(tokens))
    if any(t.kind == "OR" for _, t in top):
        return (tokens,)
    positions = [i for i, t in top if t.kind == "AND"]
    if not positions:
        return (tokens,)
    clauses = []
    for start, end in zip([-1, *positions], [*positions, len(tokens)], strict=True):
        clauses.extend(_connect_conjuncts(tokens[start + 1 : end]))
    return clauses


def _connect_guard_fact(form, tokens):
    negated = bool(tokens and tokens[0].text == "not" and tokens[1:2] and tokens[1].kind == "LPAREN")
    if negated:
        inner = _connect_ungroup(tokens[1:])
        if inner == tokens[1:]:
            return None
        tokens = inner
    operators = [(i, t) for i, t in _connect_top_level(tokens) if t.kind in {"EQ", "NEQ"}]
    if len(operators) != 1:
        return None
    split, operator = operators[0]
    if negated and operator.kind != "EQ":
        return None
    left, right = _connect_ungroup(tokens[:split]), _connect_ungroup(tokens[split + 1 :])
    if len(left) == 1 and left[0].kind == "STR":
        left, right = right, left
    if len(right) != 1 or right[0].kind != "STR" or not left or len(left) % 2:
        return None
    if any(t.kind != ("SLASH" if i % 2 == 0 else "QNAME") for i, t in enumerate(left)):
        return None
    path = "".join(t.text for t in left)
    if form.in_repeat(path) or not any(_local(q) in {"input", "select1"} for q in form.question_controls(path)):
        return None
    bind = form.bind(path)
    if bind is not None and (bind.get("type") or "string").split(":")[-1] not in {"string", "select1"}:
        return None
    return path, right[0].text[1:-1], (operator.kind == "EQ") != negated


def _connect_guards(form, wrapper):
    """Only a scalar answer shared by the whole form rules out a pair of placements."""
    guards = []
    for node in (wrapper, *wrapper.iterancestors()):
        if node not in form.paths:
            break
        expr = _bind_text(form, node, "relevant")
        if not expr:
            continue
        for clause in _connect_conjuncts(xpath_tokens(expr) or ()):
            if tuple(t.text for t in clause) == ("false", "(", ")"):
                return None
            guard = _connect_guard_fact(form, clause)
            if guard is not None:
                guards.append(guard)
    return guards


def _connect_exclusive(guards):
    for i, (path, value, equal) in enumerate(guards):
        for other, v, eq in guards[i + 1 :]:
            if path == other and ((equal and eq and value != v) or (equal != eq and value == v)):
                return True
    return False


def _connect_entity(form, wrapper):
    leaf = wrapper.find(f"{{{CONNECT_NAMESPACE}}}deliver/{{{CONNECT_NAMESPACE}}}entity_id")
    if leaf is None:
        return None, None
    text = _bind_text(form, leaf, "calculate")
    parsed = xpath_tokens(text) or ()
    if not text:
        return leaf.text or "", leaf
    if len(parsed) == 1 and parsed[0].kind == "STR":
        return parsed[0].text[1:-1], leaf
    return None, leaf


def _connect_query_is_injective(form, value):
    """The worker's joined list is injective only where spaces cannot split an ID."""
    tokens = xpath_tokens(value) or ()
    if len(tokens) >= 6 and tuple(t.text for t in tokens[:2]) == ("join", "(") and tokens[2].kind == "STR":
        if tokens[2].text[1:-1] != " " or tokens[3].text != "," or tokens[-1].text != ")":
            return False
        tokens = _connect_ungroup(tokens[4:-1])
    if len(tokens) == 1 and tokens[0].kind == "STR":
        ids = tokens[0].text[1:-1].split(" ")
        return all(ids) and len(ids) == len(set(ids))
    tree = form.tree(value)
    joined = _call_of(tree, "join", 2)
    if joined is not None and joined[0] == ["text", " "]:
        tree = joined[1]
    if not isinstance(tree, list) or tree[:2] != ["path", "instance:casedb"]:
        return False
    case_type, start, end = _case_predicate_scope(tree)
    if case_type is None or len(tree[4]) != 3 or list(tree[4][-1]) != ["attribute", "case_id", 0]:
        return False
    for predicate in tree[3][start:end]:
        negated = _call_of(predicate, "not", 1)
        args = _call_of(negated[0], "contains", 2) if negated else None
        if args and _bare_read(args[0], "attribute") == "case_id" and args[1] == ["text", " "]:
            return True
    return False


def _model_setvalues(form):
    """The setvalues the model holds as its own children, whatever their event, in document order: what a
    Connect activity's row and recipient rules read of the values a form sets."""
    return [] if form.model is None else list(form.model.iterfind(f"{{{XFORMS}}}setvalue"))


def _connect_initial_value(form, path, event):
    writes = [action for action in _model_setvalues(form) if _held_ref(action) == path]
    if len(writes) == 1 and (writes[0].get("event") or "").split() == [event]:
        return writes[0].get("value") or ""
    return ""


def _connect_iteration_unique(form, container, row, attribute, repeats):
    outer = [p for p in repeats if p != form.paths[container]]
    counts = dict(form.counted_repeats)
    if any(_connect_count_limit(form, counts.get(p, "")) > 1 for p in outer) or _bind_text(form, row, "relevant"):
        return False
    base, item = form.paths[container], form.paths[row]
    current = form.bind(base + "/@current_index")
    if current is None or _token_texts(current.get("calculate") or "") != _token_texts(f"count({item})"):
        return False
    if _token_texts(_connect_initial_value(form, item + "/@index", "jr-insert")) != _token_texts(
        f"int({base}/@current_index)"
    ):
        return False
    if attribute == "index":
        return True
    if attribute != "id" or _token_texts(_connect_initial_value(form, item + "/@id", "jr-insert")) != _token_texts(
        f"selected-at({base}/@ids, ../@index)"
    ):
        return False
    return _connect_query_is_injective(
        form, _connect_initial_value(form, base + "/@ids", "jr-insert" if outer else "xforms-ready")
    )


def _connect_count_placement_unique(form, row, member, repeats):
    """A count-placement row stores its index at insertion. Its ID selects
    the same index from a space-separated query result. Inspect the row guard,
    the count's source and both writers of the ID before relying on either."""
    row_path = form.paths[row]
    wrapper = row.getparent()
    if wrapper not in form.paths or row_path not in repeats or _local(row) != "item":
        return False
    counts = dict(form.counted_repeats)
    if any(_connect_count_limit(form, counts.get(path, "")) > 1 for path in repeats if path != row_path):
        return False
    controls = [c for c in form.controls.get(row_path, ()) if _local(c) == "repeat"]
    if len(controls) != 1 or _token_texts(controls[0].get(f"{{{JAVAROSA}}}noAddRemove") or "") != ("true", "(", ")"):
        return False
    count_path = counts.get(row_path)
    count_node = form.node(count_path) if count_path else None
    if count_node is None or isinstance(count_node, tuple) or count_node.getparent() is not wrapper:
        return False
    count_bind = form.bind(count_path)
    if count_bind is None or (count_bind.get("type") or "").split(":")[-1] != "int":
        return False
    if _token_texts(_bind_text(form, row, "relevant")) != _token_texts(f"position() < ../{_local(count_node)}"):
        return False
    ids = _token_texts(count_bind.get("calculate") or "")
    if len(ids) != 6 or ids[:4] != ("count-selected", "(", "..", "/") or ids[-1] != ")":
        return False
    ids_node = form.node(form.paths[wrapper] + "/" + ids[4])
    if ids_node is None or isinstance(ids_node, tuple) or form.question_controls(form.paths[ids_node]):
        return False
    members = [node for node in row if isinstance(node.tag, str) and _local(node) == member]
    if len(members) != 1:
        return False
    node = members[0]
    path = form.paths[node]
    if form.question_controls(path) or (node.text or "").strip():
        return False
    bind = form.bind(path)
    if bind is None:
        return False

    def is_stored_index(node):
        bind = form.bind(form.paths[node])
        return (
            bind is not None
            and (bind.get("type") or "").split(":")[-1] == "int"
            and not bind.get("calculate")
            and not form.question_controls(form.paths[node])
            and _token_texts(_connect_initial_value(form, form.paths[node], "jr-insert"))
            == _token_texts("position(..)")
        )

    if is_stored_index(node):
        return True
    defaults = [action for action in _model_setvalues(form) if _held_ref(action) == path]
    if not _count_placement_row_id(form, node, path, bind, defaults):
        return False
    branches = _call_of(form.tree(bind.get("calculate")), "if", 3)
    selected = _call_of(branches[1], "selected-at", 2)
    actual_ids = _relative_read(selected[0], path)
    index_path = _relative_read(selected[1], path)
    index = form.node(index_path) if index_path else None
    return (
        actual_ids == form.paths[ids_node]
        and index is not None
        and not isinstance(index, tuple)
        and is_stored_index(index)
        and _connect_query_is_injective(form, _bind_text(form, ids_node, "calculate"))
    )


def _connect_recipient_unique(form, wrapper, repeats):
    """Read the native all-row constraint and bind from their wire addresses.
    Vellum's model iteration index is unique in the repeat that supplied it.
    A second varying outer repeat restarts those indices."""
    _, leaf = _connect_entity(form, wrapper)
    if leaf is None or not repeats:
        return False
    tokens = _token_texts(_bind_text(form, leaf, "calculate"))
    target = leaf
    while tokens[:2] == ("..", "/"):
        if target is None:
            return False
        target = target.getparent()
        tokens = tokens[2:]
    if target is None or target not in form.paths:
        return False
    parent = target.getparent()
    if len(tokens) == 2 and tokens[0] == "@" and parent in form.model_repeats and _local(target) == "item":
        return _connect_iteration_unique(form, parent, target, tokens[1], repeats)
    if len(tokens) == 1 and _connect_count_placement_unique(form, target, tokens[0], repeats):
        return True
    if len(repeats) != 1:
        return False
    repeat = form.node(repeats[0])
    if target is not repeat or len(tokens) != 1 or repeat.getparent() is not form.data_root:
        return False
    path = f"{repeats[0]}/{tokens[0]}"
    node = form.node(path)
    if node is None or node.text or _bind_text(form, repeat, "relevant") or _bind_text(form, node, "relevant"):
        return False
    bind = form.bind(path)
    if bind is None or (bind.get("type") or "string").split(":")[-1] != "string" or bind.get("calculate"):
        return False
    if any(_held_ref(action) == path for action in _model_setvalues(form)):
        return False
    if not any(_local(q) == "input" for q in form.question_controls(path)):
        return False
    if _token_texts(_bind_text(form, node, "required")) != ("true", "(", ")"):
        return False
    values = f"{repeats[0]}[true()]/{tokens[0]}"
    constraint = xpath_tokens(_bind_text(form, node, "constraint")) or ()

    # Normalize quote choice at the token level. Every nonempty separator
    # works, but both sides must use the same string and the same all-row path.
    def normalized(tokens):
        return tuple((t.kind, t.text[1:-1] if t.kind == "STR" else t.text) for t in tokens)

    for clause in _connect_conjuncts(constraint):
        literals = [t for t in clause if t.kind == "STR"]
        if len(literals) != 2 or not literals[0].text[1:-1] or literals[0].text[1:-1] != literals[1].text[1:-1]:
            continue
        separator = literals[0].text
        left = f"string-length(join({separator}, {values}))"
        right = f"string-length(join({separator}, distinct-values({values})))"
        alternatives = [normalized(xpath_tokens(f"{l} = {r}")) for l, r in ((left, right), (right, left))]
        if normalized(clause) in alternatives:
            return True
    return False


def connect_colliding_activities(kinds):
    """Classify the particular reached wrapper against the other occurrences in this submitted form."""

    def applies(use, manifest):
        part = _connect_part(use)
        if not part or part[1] is not part[2] or part[3] not in kinds or part[4] is None:
            return False
        form, node, wrapper, role, own = part
        repeats, limit = _connect_limits(form, wrapper)
        guards = _connect_guards(form, wrapper)
        if not limit or guards is None or _connect_exclusive(guards):
            return False
        for candidate in form.paths:
            other_role = candidate.get(f"{{{VELLUM}}}role")
            if other_role not in kinds or (len(kinds) > 1 and other_role == role):
                continue
            other = candidate.find(f"{{{CONNECT_NAMESPACE}}}{CONNECT_ROLES[other_role]}")
            if other is None:
                continue
            if candidate is wrapper:
                if limit == 1 or (role == "ConnectDeliverUnit" and _connect_recipient_unique(form, wrapper, repeats)):
                    continue
            _, other_limit = _connect_limits(form, candidate)
            other_guards = _connect_guards(form, candidate)
            if not other_limit or other_guards is None or _connect_exclusive(guards + other_guards):
                continue
            if len(kinds) == 1 and role != "ConnectAssessment" and own.get("id") != other.get("id"):
                continue
            if len(kinds) == 1 and role == "ConnectDeliverUnit" and candidate is not wrapper:
                first, _ = _connect_entity(form, wrapper)
                second, _ = _connect_entity(form, candidate)
                if first is not None and second is not None and first != second:
                    continue
            return True
        return False

    return applies


def form_name_read_as_an_instance(use, manifest):
    """``forms-and-case-writes/form-name-read-as-an-instance``: a form whose name in the app's default language
    (``Application.default_language``: the first of ``langs``, ``en`` where there is none) holds text CommCare HQ's
    build reads as an instance. That name is the text of the form's ``<h:title>`` and its data root's ``name``,
    which HQ's form builder writes from it on every save (``views/formdesigner.py::_get_vellum_core_context``,
    ``formName``), and ``XForm.add_missing_instances`` reads both in the whole rendered form (``xform.py``). A
    name in another language reaches only the app's strings, which that scan does not read. A name that holds no
    text in the default language does not say what the source's title holds: not settled here."""
    at = _json(use)
    if at is None or at.key != "name":
        return None
    names = at.value
    if not isinstance(names, dict):
        return None
    langs = at.app.doc.get("langs") or []
    name = names.get(langs[0] if langs else "en")
    if not isinstance(name, str):
        return None
    return INSTANCE_READ.search(name) is not None


def choice_value_read_as_an_instance(use, manifest):
    """``questions/choice-value-read-as-an-instance``: a choice's value holding text CommCare HQ's build reads as an
    instance, which ``XForm.add_missing_instances`` reads in the whole rendered form, a choice's ``<value>`` text
    among the rest (``xform.py``)."""
    form, element = _form_element(use)
    if form is None:
        return None
    item = element.getparent()
    if _local(element) != "value" or item is None or _local(item) != "item":
        return False
    select = item.getparent()
    if select is None or _local(select) not in SELECTS:
        return False
    return INSTANCE_READ.search(_choice_value(item)) is not None


def no_add_remove_without_count(use, manifest):
    """``questions/jr-noaddremove-without-jr-count``: a ``<repeat>`` with ``jr:noAddRemove`` and no ``jr:count``,
    which Vellum filters out (``mugs/types/group.js``, Repeat's ``controlChildFilter`` writes it only beside a
    count)."""
    form, element = _form_element(use)
    if form is None:
        return None
    if _local(element) != "repeat" or element.get(f"{{{JAVAROSA}}}noAddRemove") is None:
        return False
    return not (element.get(f"{{{JAVAROSA}}}count") or "").strip()


def user_repeat_in_field_list(use, manifest):
    """``questions/user-controlled-repeat-inside-a-question-list-…``: a ``<repeat>`` without a ``jr:count`` inside a
    group whose appearance is ``field-list`` in any case (Android reads such a group as the screen's host, comparing
    the whole appearance ignoring case, ``FormEntryController.isHostWithAppearance``, and cannot add rows there;
    Vellum asks a Repeat Count of a repeat in a Question List)."""
    form, element = _form_element(use)
    if form is None:
        return None
    if _local(element) != "repeat" or (element.get(f"{{{JAVAROSA}}}count") or "").strip():
        return False
    node = element.getparent()
    while node is not None and node is not form.body:
        if _local(node) == "group" and (node.get("appearance") or "").lower() == "field-list":
            return True
        node = node.getparent()
    return False


def _resolved(context, steps):
    """The path a location path's steps name from a node's path (``context``, as ``Form.paths`` writes one, or
    ``/`` for the document's root), each step as HQ's XPath grammar reads it (the observation's ``trees``): None
    where a step is other than the parent, the node itself, or a child or an attribute by name without a
    predicate (another axis, a node test, a predicate, a filter)."""
    names = [name for name in context.split("/") if name]
    for axis, test, predicates in steps:
        if predicates:
            return None
        if (axis, test) == ("parent", "node()"):
            if not names:
                return None
            names.pop()
        elif (axis, test) == ("self", "node()"):
            continue
        elif axis in ("child", "attribute") and test != "*" and not test.endswith(")"):
            names.append(f"@{test}" if axis == "attribute" else test)
        else:
            return None
    return "/" + "/".join(names)


def _node_path(form, node):
    """A main-instance node's path as ``Form.paths`` writes it (an attribute's as its element's and ``/@name``), or
    None."""
    if isinstance(node, tuple):
        held = form.paths.get(node[0])
        return None if held is None else f"{held}/@{node[1]}"
    return form.paths.get(node) if node is not None else None


def _tree_reads(form, text, context=None):
    """The main-instance paths an expression reads, by its structure as HQ's XPath grammar reads it (the
    observation's ``trees``): each path from the document's root, and each path from ``current()`` or relative
    path outside a predicate read from ``context`` (the path of the node the expression is evaluated at,
    ``_resolved``), with None in place of one whose steps this does not follow; None where the records hold no
    structure of the expression or it reads the form's nodes in a way this does not place."""
    tree = form.tree(text)
    if tree is None:
        return None
    found = []

    def walk(node, where):
        kind = node[0]
        if kind == "path":
            root, steps = node[1], node[4]
            if root == "absolute":
                found.append(_resolved("/", steps))
            elif (root == "relative" and where == "form") or root == "call:current":
                if context is None:
                    return False
                resolved = _resolved(context, steps)
                if resolved is None:
                    return False
                found.append(resolved)
            elif root == "relative" and where == "predicate":
                return False
            inner = "instance" if root.startswith("instance:") else "predicate"
            return all(walk(predicate, inner) for predicate in node[3])
        if kind == "binary":
            return walk(node[2], where) and walk(node[3], where)
        if kind == "negative":
            return walk(node[1], where)
        if kind == "call":
            return node[1] != "current" and all(walk(argument, where) for argument in node[2])
        return True

    return found if walk(tree, "form") else None


def _under_path(path, held):
    return path == held or path.startswith(f"{held}/")


def _reads_rows(form, text, rows, seen, context=None):
    """Whether an expression reads a node of the repeat whose rows are at ``rows`` (a node's path), directly,
    through a calculate it reads, or through another counted repeat whose rows it reads (that repeat's count):
    True, False, or None where a part it reads is not placed."""
    if text in seen:
        return False
    paths = _tree_reads(form, text, context)
    if paths is None:
        return None
    unsure = False
    seen = seen | {text}
    for path in paths:
        if path is None:
            unsure = True
            continue
        if _under_path(path, rows):
            return True
        if form.node(path) is None:
            unsure = True
            continue
        through = []
        bind = form.bind(path)
        if bind is not None and (bind.get("calculate") or "").strip():
            through.append((bind.get("calculate"), path))  # a calculate is evaluated at its bind's node
        for other, count in form.counted_repeats:
            held = _node_path(form, form.node(other))
            if held is None:
                unsure = True
            elif held != rows and _under_path(path, held):
                through.append((count, None))
        for expression, at in through:
            reads = _reads_rows(form, expression, rows, seen, at)
            if reads:
                return True
            unsure = unsure or reads is None
    return None if unsure else False


def count_reading_its_rows(use, manifest):
    """``questions/a-count-that-depends-on-the-rows-it-creates-…``: a ``jr:count`` that reads the rows its own
    repeat creates, directly, through the calculates it reads or through another counted repeat's rows, so Core
    keeps adding rows as entry moves on. Read over the count's and the calculates' structure as HQ's XPath grammar
    reads them (the observation's ``trees``, which hold each count and each calculate)."""
    form, element = _form_element(use)
    if form is None:
        return None
    if _local(element) != "repeat":
        return False
    count = element.get(f"{{{JAVAROSA}}}count")
    if count is None or not count.strip():
        return False
    rows = _node_path(form, form.node(element.get("nodeset")))
    if rows is None:
        return None
    return _reads_rows(form, count, rows, frozenset())


def _model_iteration(use):
    """The model iteration's container whose ``vellum:role`` a use sits on, with its form; (form, None) for
    another role's."""
    form, element = _form_element(use)
    if form is None:
        return None, None
    if element.get(f"{{{VELLUM}}}role") != "Repeat" or element not in form.paths:
        return form, None
    return form, element


def model_iteration_nested(use, manifest):
    """``questions/model-iteration-repeat-nested-in-another-repeat-of-any-kind``: a model iteration's container
    inside another repeat (a body ``<repeat>``'s rows, or another model iteration's)."""
    form, container = _model_iteration(use)
    if form is None:
        return None
    if container is None:
        return False
    def fixed_query(element):
        target = f"{form.paths[element]}/@ids"
        for assignment in form.model.iterfind(f"{{{XFORMS}}}setvalue"):
            if _held_ref(assignment) == target:
                args = _call_of(form.tree(assignment.get("value")), "join", 2)
                if args and args[1][0] == "text":
                    return args[1][1]
        return None

    def count_selected(text):
        # Core splits U+0020 runs, preserves a leading empty selection
        # and discards trailing empties. A tab is part of one selection.
        trimmed = text.rstrip(" ")
        return len(re.split(" +", trimmed)) if trimmed else 0

    own = fixed_query(container)
    if own is not None and count_selected(own) == 0:
        return False
    parent = container.getparent()
    while parent is not None and parent is not form.data_root:
        path = form.paths[parent]
        for control in form.controls.get(path, ()):
            if _local(control) != "repeat":
                continue
            # Model iteration's row count is its parent's captured query.
            wrapper = parent.getparent()
            if wrapper in form.model_repeats:
                members = fixed_query(wrapper)
                if members is not None and count_selected(members) <= 1:
                    continue
                return True
            # A count in Nova's wire names the scalar question or generated
            # hidden count. A literal calculation of zero or one cannot
            # create a second address. A worker-entered count can.
            count = control.get(f"{{{JAVAROSA}}}count")
            bind = form.bind(count) if count else None
            calculated = form.tree(bind.get("calculate")) if bind is not None and bind.get("calculate") else None
            if calculated is None or calculated[0] != "number" or calculated[1] not in (0,1):
                return True
        parent = parent.getparent()
    return False


def _load_setvalues(form):
    """The model's load-time setvalues in the order Core runs them (``xforms-ready``, in document order: README,
    "Load-time values"). What one sets is read through ``_held_ref``, as Nova's reader reads a form's load
    (``xform/loadOrder.ts::effectiveLoadOrder``): one Core reads otherwise than Nova writes sets no node here, its
    form being refused under the form-level setvalue's entry."""
    return [
        setvalue
        for setvalue in form.model.iterfind(f"{{{XFORMS}}}setvalue")
        if "xforms-ready" in (setvalue.get("event") or "").split()
    ]


def _iteration_ids(form, container):
    """The setvalue that snapshots the wrapper IDs, at ready or at its containing row's insertion."""
    target = f"{form.paths[container]}/@ids"
    return next((s for s in form.model.iterfind(f"{{{XFORMS}}}setvalue") if _held_ref(s) == target), None)


def _insertion_scope(form, path):
    """The nearest body repeat row that owns this concrete action."""
    return max(
        (
            row for row in form.repeat_paths
            if path and (path == row or path.startswith(row + "/"))
            and any(_local(control) == "repeat" for control in form.controls.get(row, ()))
        ),
        key=len, default=None,
    )


def _before_capture(form, assignment):
    event = assignment.get("event")
    scope = _insertion_scope(form, _held_ref(assignment))
    earlier = []
    for action in form.model.iterfind(f"{{{XFORMS}}}setvalue"):
        if action is assignment:
            break
        if action.get("event") == event and _insertion_scope(form, _held_ref(action)) == scope:
            earlier.append(action)
    return earlier


def _relevance(form, element):
    """The ``relevant`` of the bind Core applies to an element's path, or None."""
    bind = form.bind(form.paths.get(element))
    relevant = bind.get("relevant") if bind is not None else None
    return relevant.strip() if relevant and relevant.strip() else None


def model_iteration_hides_earlier_row(use, manifest):
    """Core's insertion counter counts only visible rows; support only the editable first/later comparisons."""
    from proof.checks.xpath_tree import tree

    form, container = _model_iteration(use)
    if form is None:
        return None
    if container is None or form.body is None:
        return False
    wrapper = form.paths[container]
    if _insertion_scope(form, wrapper) is not None:
        return False
    path = f"{wrapper}/item"
    bind = form.bind(path)
    if bind is None or not bind.get("relevant"):
        return False
    condition = tree(bind.get("relevant"))
    match condition:
        case ("call", "if", (("EQ", left, right), first, later)):
            pass
        case _:
            return False
    if {left, right} != {("call", "position", ()), ("num", 0)}:
        return False
    ids = _iteration_ids(form, container)
    if ids is None:
        return None
    match tree(ids.get("value") or ""):
        case ("call", "join", (("str", " "), ("str", fixed))):
            if len(re.split(" +", fixed.rstrip(" "))) <= 1:
                return False
    repeats = [control for control in form.controls.get(path, ()) if _local(control) == "repeat"]
    if len(repeats) != 1:
        return None
    earlier_controls = set()
    for control in form.body.iter():
        if control is repeats[0]:
            break
        earlier_controls.add(control)

    def answer(branch):
        if branch[0] != "EQ":
            return None
        for operand, comparison in ((branch[1], branch[2]), (branch[2], branch[1])):
            if comparison[0] != "str" or re.fullmatch(r"[A-Za-z0-9]+", comparison[1]) is None:
                continue
            match operand:
                case ("path", "SLASH", None, steps) if len(steps) >= 2 and all(
                    step[:2] == ("step", "child") and not step[3] for step in steps
                ):
                    names = [step[2] for step in steps]
                    if names[0] != _local(form.data_root):
                        continue
                    field_path = "/" + "/".join(names)
                    if form.node(field_path) is None or _insertion_scope(form, field_path) is not None:
                        continue
                    # The control may be at the root while its submitted node
                    # inherits relevance from a group it is stored in.
                    parents = ("/" + "/".join(names[:depth]) for depth in range(2, len(names)))
                    if any(
                        _relevance(form, form.node(parent))
                        or not any(_local(outer) == "group" for outer in form.controls.get(parent, ()))
                        for parent in parents
                    ):
                        continue
                    field_bind = form.bind(field_path)
                    controls = form.controls.get(field_path, ())
                    if len(controls) != 1:
                        return None
                    control = controls[0]
                    if (
                        _local(control) == "input" and not control.get("appearance")
                        and control in earlier_controls
                        and control.getparent() is form.body and field_bind is not None
                        and field_bind.get("type", "xsd:string") == "xsd:string"
                        and not any(field_bind.get(key) for key in ("relevant", "readonly", "constraint", "calculate"))
                    ):
                        return field_path, comparison[1]
        return None

    first_answer, later_answer = answer(first), answer(later)
    return first_answer is not None and later_answer is not None and first_answer != later_answer


def model_iteration_under_late_relevance(use, manifest):
    """``questions/model-iteration-repeat-under-an-ancestor-that-core-s-load-can…``: a model iteration under an
    ancestor that Core's load can leave not relevant where its setvalues run, on an opening where the ancestor can
    become relevant later (README, "Load-time values": a node is relevant until its condition first runs, which an
    earlier load-time setvalue setting a node it reads makes it do; one written exactly ``false()`` is never
    relevant, so the repeat never shows). Each ancestor's condition is read over its structure as HQ's XPath grammar
    reads it (the observation's ``trees``, ``_hidden_at``)."""
    form, container = _model_iteration(use)
    if form is None:
        return None
    if container is None:
        return False
    ancestors = []
    node = container.getparent()
    while node is not None and node is not form.data_root:
        relevant = _relevance(form, node)
        if relevant == "false()":
            return False
        if relevant is not None:
            ancestors.append(node)
        node = node.getparent()
    if not ancestors:
        return False
    ids = _iteration_ids(form, container)
    if ids is None:
        return None
    earlier = _before_capture(form, ids)
    if not earlier:
        return False
    # A worker-dependent condition is an input; only proven suppression belongs to this refusal.
    return any(_hidden_at(form, ancestor, earlier) is True for ancestor in ancestors)


def _hidden_at(form, element, earlier):
    """Whether Core's load leaves an element with a relevance condition not relevant after the load-time setvalues
    ``earlier``, on an opening where it can become relevant later: True, False, or None where the records do not
    settle it. Its condition has run there where one of them set a node it reads (a calculated node it reads, or one
    under a condition, is not followed: None); its value there is read where every node it reads holds
    a value the load settles (``_condition_at``); and it can become relevant later where it reads an answer a
    question takes."""
    condition = form.bind(form.paths[element]).get("relevant")
    reads = _tree_reads(form, condition, form.paths[element])
    if reads is None or None in reads:
        return None
    nodes = [form.node(path) for path in reads]
    if None in nodes or any(_computed(form, path) for path in reads):
        return None  # a calculated node, or one under a condition, is not followed
    set_here = {form.node(_held_ref(setvalue)) for setvalue in earlier} - {None}
    if not any(node in set_here for node in nodes):
        return False  # its condition has not run where the iteration's setvalues run: relevant there
    value = _condition_at(form, form.tree(condition), form.paths[element], earlier)
    if value is None:
        return None
    if value:
        return False
    return any(form.question_controls(path) for path in reads)


def _condition_at(form, tree, context, earlier):
    """A condition's truth after the load-time setvalues ``earlier``, where it compares nodes those set to literals
    (``=``, ``!=``, ``and``, ``or``, ``not()``, ``true()``, ``false()``): True, False, or None for anything else."""
    if tree is None:
        return None
    kind = tree[0]
    if kind == "call" and tree[1] in ("true", "false") and not tree[2]:
        return tree[1] == "true"
    if kind == "call" and tree[1] == "not" and len(tree[2]) == 1:
        value = _condition_at(form, tree[2][0], context, earlier)
        return None if value is None else not value
    if kind != "binary":
        return None
    if tree[1] in ("and", "or"):
        sides = [_condition_at(form, side, context, earlier) for side in tree[2:]]
        if tree[1] == "and":
            return False if False in sides else None if None in sides else True
        return True if True in sides else None if None in sides else False
    if tree[1] not in ("=", "!=", ">", ">=", "<", "<="):
        return None
    values = [_value_at(form, side, context, earlier) for side in tree[2:]]
    if None in values:
        return None
    (left, left_number), (right, right_number) = values
    if tree[1] in (">", ">=", "<", "<="):
        try:
            l, r = float(left), float(right)
        except ValueError:
            return False
        return {">": l > r, ">=": l >= r, "<": l < r, "<=": l <= r}[tree[1]]
    if left_number or right_number:  # XPath compares as numbers where either side is one
        try:
            same = float(left) == float(right)
        except ValueError:
            same = False
    else:
        same = left == right
    return same if tree[1] == "=" else not same


def _value_at(form, tree, context, earlier):
    """A literal's text, or a node's value after the load-time setvalues ``earlier`` where the last of them to set
    it set a literal (``(text, whether it is a number)``); None otherwise."""
    if tree[0] == "text":
        return tree[1], False
    if tree[0] == "number":
        return str(tree[1]), True
    if tree[0] != "path":
        return None
    path = _resolved(context, tree[4]) if tree[1] in ("relative", "call:current") else None
    path = _resolved("/", tree[4]) if tree[1] == "absolute" else path
    node = form.node(path) if path is not None else None
    if node is None:
        return None
    for setvalue in reversed(earlier):
        if form.node(_held_ref(setvalue)) is node:
            value = form.tree(setvalue.get("value"))
            return _value_at(form, value, context, []) if value is not None and value[0] in ("text", "number") else None
    return None


def _blank_at_load(form, path, setvalue):
    """Whether a main-instance node an expression of a load-time setvalue reads is blank there on every opening
    (README, "Load-time values"): True, False, or None where the records do not settle it."""
    node = form.node(path)
    if node is None:
        return None
    element = _target_element(node)
    if _insertion_scope(form, path) != _insertion_scope(form, _held_ref(setvalue)):
        return False  # another page or an earlier row may already hold the worker's answer
    earlier = _before_capture(form, setvalue)
    if any(form.node(_held_ref(other)) == node for other in earlier):
        return False  # an earlier load-time setvalue gave it its value there
    holder = element
    conditions = False
    while holder is not None and holder is not form.data_root:
        relevant = _relevance(form, holder)
        if relevant == "false()":
            return True  # applied before the load: never relevant there
        conditions = conditions or relevant is not None
        holder = holder.getparent()
    if conditions and earlier:
        return None  # an earlier setvalue may have run a condition that hides it
    bind = form.bind(path)
    if bind is not None and (bind.get("calculate") or "").strip():
        return True if not earlier else None  # a calculate first runs after the load, unless an earlier one feeds it
    if isinstance(node, tuple):
        return not node[0].get(node[1])
    if _children(element):
        return True  # Core keeps no value on an element with children (XFormParser.loadInstanceData)
    return not "".join(element.itertext())  # instance text is its value at load; else entered, or set later


def model_iteration_reading_blank_answer(use, manifest):
    """``questions/model-iteration-repeat-whose-query-reads-a-form-answer-that-is…``: a model iteration whose query
    (its ``@ids`` load-time setvalue, ``modeliteration.js``) reads a form answer that is blank where that setvalue
    runs, on every opening: one entered in the form, one only a later setvalue (a later default, or HQ's build's
    appended values) sets, a calculated value no earlier setvalue feeds, or one under a condition written
    ``false()``. Read over the query's structure as HQ's XPath grammar reads it (the observation's ``trees``, which
    hold every load-time setvalue's value)."""
    form, container = _model_iteration(use)
    if form is None:
        return None
    if container is None:
        return False
    ids = _iteration_ids(form, container)
    if ids is None:
        return None
    args = _call_of(form.tree(ids.get("value")), "join", 2)
    if args is None:
        return None
    query = args[1]
    if query[0] != "path":
        return False
    if query[1] in ("absolute", "relative", "call:current") and not query[3]:
        context = "/" if query[1] == "absolute" else _node_path(form, form.node(_held_ref(ids)))
        path = _resolved(context, query[4])
        return bool(path) and _blank_at_load(form, path, ids) is True
    if query[1] != "instance:casedb" or not query[3] or list(query[3][0]) != ["text", "casedb"]:
        return False
    steps = query[4]
    if len(steps) != 3 or list(steps[0]) != ["child", "casedb", 0] or list(steps[1][:2]) != ["child", "case"] or list(steps[2]) != ["attribute", "case_id", 0]:
        return False
    for condition in query[3][1:]:
        if condition[:2] != ["binary", "="]:
            continue
        for key, read in (condition[2:], reversed(condition[2:])):
            if _bare_read(key, "attribute") != "case_id" or read[:2] != ["path", "absolute"] or read[3]:
                continue
            path = _resolved("/", read[4])
            if path and _blank_at_load(form, path, ids) is True:
                return True
    return False


def _lookup_itemset_predicate(use):
    """The predicate on a declared fixture's row step, from the independent XPath parser."""
    form, itemset = _form_element(use)
    if form is None or _local(itemset) != "itemset":
        return form, None
    tree = expression_tree(itemset.get("nodeset") or "")
    if not tree or tree[0] != "path" or not tree[1].startswith("instance:"):
        return form, None
    instance = tree[1].removeprefix("instance:")
    src = dict(form.declared_instances).get(instance)
    if src is None or not src.startswith("jr://fixture/item-list:"):
        return form, None
    tag = src.removeprefix("jr://fixture/item-list:")
    if tree[4] != [["child", f"{tag}_list", 0], ["child", tag, 1]] or len(tree[3]) != 2:
        return form, None
    return form, tree[3][1]


def itemset_undeclared_unscanned_source(use, manifest):
    form, itemset = _form_element(use)
    if form is None:
        return None
    source = expression_tree(itemset.get("nodeset") or "")
    if not source or source[0] != "path" or not source[1].startswith("instance:"):
        return False
    name = source[1].removeprefix("instance:")
    if name in dict(form.declared_instances):
        return False
    if form.app_form is None:
        return name not in scanned_instance_names(etree.tostring(form.root, encoding="unicode"))
    if form.readings is None:
        # An app form's scan is HQ's build pipeline as the observation ran it, which a reading with no observation
        # (a variant's parity, ``parity.source_uses`` without readings) does not hold: the class's to say.
        return None
    # Observe every installed language profile, whose itext can supply an
    # instance used elsewhere even when the choice expression does not.
    _ = form.scanned_instance_ids
    return not any(name in scan.get("names", ()) for scan in form.scans.values()) and name not in form.working_instances


def itemset_changes_repeat_ancestry(use, manifest):
    """Core's implicit repeat competes with the enclosing repeat of a bound body control."""
    from proof.checks.xpath_tree import tree

    form, itemset = _form_element(use)
    if form is None:
        return None
    source = tree(itemset.get("nodeset") or "")
    if not source or source[0] != "path":
        return False
    _, start, base, steps = source
    if start == "DBL_SLASH" or base not in (None, ("call", "current", ())):
        return False
    if start == "SLASH" and base is None and not steps:
        return True
    context = form.control_path(itemset.getparent())
    path = [] if start == "SLASH" and base is None else (context or "").strip("/").split("/")
    for _, axis, name, _ in steps:
        if axis == "self":
            continue
        if axis == "parent" and path:
            path.pop()
        elif axis == "child" and "*" not in name and name != "node()":
            path.append(name)
        else:
            return False
    key = "/" + "/".join(path)
    if any(_local(c) == "repeat" for c in form.controls.get(key, ())):
        return False
    return any((p == key or p.startswith(key + "/")) and any(_local(c) in QUESTION_CONTROLS for c in controls)
               for p, controls in form.controls.items())


def itemset_position_of_number(use, manifest):
    """A normal lookup itemset reaches Core's nodeset cast with a literal number."""
    form, predicate = _lookup_itemset_predicate(use)
    if form is None:
        return None
    if predicate is None:
        return False

    def directly(node):
        if node[:2] != ["call", "position"] or len(node[2]) != 1:
            return False
        argument, = node[2]
        return argument[0] == "number" or (argument[0] == "negative" and argument[1][0] == "number")

    return directly(predicate) or (
        predicate[0] == "binary" and predicate[1] in ("=", "!=", "<", "<=", ">", ">=")
        and any(directly(operand) for operand in predicate[2:])
    )


def itemset_literal_row_index(use):
    """Distinguish a preserved fixture ordinal from a remaining bare numeric filter."""
    from proof.checks.xpath_tree import fixture_itemset_number

    form, itemset = _form_element(use)
    if form is None:
        return None
    numeric = fixture_itemset_number(itemset.get("nodeset") or "", dict(form.declared_instances))
    if numeric is None:
        return None
    return "ordinal" if numeric[2] is not None else "other-number"


def queried_worker_choice_value(use):
    """Classify projections by the node the worker actually selected.

    Core contextualizes each binding at that node (XFormParser.getAbsRef).
    A parent step cannot be bound this way, including in a sort reference.
    An instance-datum is supplied by the entry opening the form.
    """
    from proof.checks.xpath_tree import tree

    form, node = _form_element(use)
    if form is None:
        return False
    itemset = node if _local(node) == "itemset" else node.getparent()
    if itemset is None or _local(itemset) != "itemset":
        return False
    rows = tree(itemset.get("nodeset") or "")
    if not rows or rows[:2] != ("path", "SLASH"):
        return False
    _, _, instance, steps = rows
    if not instance or instance[:2] != ("call", "instance") or len(instance[2]) != 1:
        return False
    argument, = instance[2]
    if argument[0] != "str" or any(step[1] != "child" for step in steps):
        return False
    src = dict(form.declared_instances).get(argument[1])
    children = _children(itemset)
    fields = {_local(child): tree(child.get("ref") or "") for child in children}
    if (len(fields) != len(children) or set(fields) not in ({"label", "value"}, {"label", "value", "sort"})
            or not all(path and path[:3] == ("path", None, None)
                       and all(step[1] in ("attribute", "child", "self") for step in path[3])
                       for path in fields.values())):
        return False
    def local_test(expr):
        if expr[0] in ("num", "str"):
            return True
        if expr[0] == "path":
            return (expr[:3] == ("path", None, None) and len(expr[3]) == 1
                    and expr[3][0][1] in ("attribute", "self", "child") and not expr[3][0][3])
        if expr[0] == "call":
            return ((expr[1] in ("position", "true", "false") and not expr[2]) or
                    (expr[1] in ("upper-case", "lower-case", "string-length") and len(expr[2]) == 1
                     and local_test(expr[2][0])))
        return expr[0] in ("EQ", "NEQ", "LT", "LTE", "GT", "GTE") and all(local_test(e) for e in expr[1:])

    if not all(local_test(expr) for path_steps in (steps, *(path[3] for path in fields.values()))
               for step in path_steps for expr in step[3]):
        return False
    names = tuple(step[2] for step in steps)

    def projected_details(attributes):
        # A link, group-data leaf or chosen ID supplies its own value. Only
        # the first two have attributes that can identify the entry.
        return all(len(path[3]) == 1 and (
            path[3][0][1:3] == ("self", "node()")
            or (path[3][0][1] == "attribute" and path[3][0][2] in attributes)
        ) for path in fields.values())

    if src == "jr://fixture/user-groups" and names == ("groups", "group", "group_data", "data"):
        return projected_details({"key"})
    if src and src == f"jr://instance/selected-entities/{argument[1]}" and names == ("results", "value"):
        entries = _form_entries(form)
        return bool(entries and all(entry.xpath(
            "./session/instance-datum[@id=$datum]", datum=argument[1]
        ) for entry in entries)) and projected_details(set())
    if src != "jr://instance/casedb" or names[:2] != ("casedb", "case"):
        return False
    if len(names) == 4 and names[2] == "index":
        return projected_details({"case_type", "relationship"})
    if len(names) != 2:
        return False
    unmatched_status = any(
        predicate[0] == "EQ" and predicate[1] == tree("@status")
        and predicate[2][0] == "str" and predicate[2][1] not in ("open", "closed")
        for predicate in steps[-1][3]
    )
    return (all(len(path[3]) == 1 for path in fields.values())
            and (fields["value"] != tree("@case_id") or unmatched_status))


def case_itemset_survey_readiness(use):
    """The retained all-type case itemset with a row-local property filter."""
    form, itemset = _form_element(use)
    if form is None or _local(itemset) != "itemset":
        return False
    if dict(form.declared_instances).get("casedb") != "jr://instance/casedb":
        return False
    children = [(_local(child), child.get("ref")) for child in _children(itemset)]
    projections = dict(children)
    authored_columns = children == [
        ("label", "survey_phase"), ("value", "@case_id"), ("sort", "case_name"),
    ]
    restored_external_id = (
        [tag for tag, _ in children] == ["label", "value", "sort"]
        and projections["value"] == "@case_id"
        and projections["label"] in ("external_id", "@external_id")
        and projections["sort"] in ("external_id", "@external_id")
    )
    if authored_columns or restored_external_id:
        return expression_tree(itemset.get("nodeset") or "") == expression_tree(
            "instance('casedb')/casedb/case[survey_ready = 'yes']"
        )
    return (children == [("label", "case_name"), ("value", "@case_id")]
            and expression_tree(itemset.get("nodeset") or "") in (
                expression_tree("instance('casedb')/casedb/case[survey_ready = 'yes']"),
                expression_tree("instance('casedb')/casedb/case[survey_ready = 'yes' or survey_ready = 'pending']"),
                expression_tree("instance('casedb')/casedb/case[survey_ready = 'yes' or survey_phase = 'pending']"),
                expression_tree("instance('casedb')/casedb/case[survey_ready = 'yes' and survey_phase = 'pending']"),
            ))


def _itemset_read(use):
    """The actual form or Search itemset slot, parsed as a row-relative XPath by the proof parser."""
    from proof.checks.xpath_tree import tree

    if isinstance(use.at, JsonAt):
        item = use.at.nearest("Itemset")
        if item is None or use.at.key not in ("label", "value", "sort"):
            return None
        value = item.get(use.at.key)
    elif isinstance(use.at, XmlAt):
        element = use.at.element
        parent = element.getparent()
        if parent is None or _local(parent) != "itemset" or _local(element) not in ("label", "value", "sort"):
            return None
        value = element.get("ref")
    else:
        return None
    return tree(value) if isinstance(value, str) else None


# What ends a name step for every XPath reader of an itemset reference: whitespace, quotes and XPath's operator
# and delimiter characters. ``:`` is left out with them, as it may start a QName's local part.
_STEP_BREAKS = frozenset(" \t\r\n'\"/[]()@=<>!|*+,:$")


def _one_non_ascii_step(element):
    """For an itemset ``ref`` the proof's parser leaves unread because it holds a non-ASCII character (it reads ASCII
    alone, ``proof.rules._xpath``): whether it is no single child or ``@`` attribute step, the shape Vellum's
    ``itemset.js::validateRefWidget`` compares as a string with the table's fields and attributes. A text that is one
    such step is decided editable (False); whether Core reads its characters as a name is the business of
    ``expressions-and-data/tag-or-field-name-core-s-xpath-lexer-does-not-read-as-a-name-any``. Any other text
    stays undecided (None)."""
    if element is None or _local(element) not in ("label", "value", "sort"):
        return None
    ref = element.get("ref")
    if not isinstance(ref, str) or ref.isascii():
        return None
    name = ref[1:] if ref.startswith("@") else ref
    if not name or set(name) & _STEP_BREAKS:
        return None
    return False


def form_itemset_ref_uneditable(use, manifest):
    from proof.rules import _xpath

    form, element = _form_element(use)
    if form is None:
        return None
    read = _itemset_read(use)
    if read is None:
        return _one_non_ascii_step(element)
    if read[:2] == ("call", "jr:itext"):
        return False
    if read[:3] != ("path", None, None):
        return True
    steps = [step for step in read[3] if step[1] != "self"]
    if len(steps) != 1 or steps[0][1] not in ("child", "attribute"):
        return True
    # A literal opening bracket interrupts Vellum's predicate stripping.
    return any(tok.kind == "STR" and "[" in tok.text for tok in _xpath.tokens(element.get("ref")))


def itemset_label_itext(use, manifest):
    """``questions/itemset-label-jr-itext-field``: an itemset label whose ``ref`` calls ``jr:itext``, which Vellum's
    lookup table widget does not find among a table's fields (``itemset.js::validateRefWidget``). Read from Core's
    parse of the reference."""
    form, element = _form_element(use)
    if form is None:
        return None
    itemset = element.getparent()
    if _local(element) != "label" or itemset is None or _local(itemset) != "itemset" or element.get("ref") is None:
        return False
    parsed = form.parsed(element.get("ref"))
    if parsed is None or "error" in parsed:
        return None
    return "jr:itext" in parsed["functions"]


# The case types Vellum's SaveToCase refuses to create, close or link (``commcare-user``) or to name at all.
USER_CASE_TYPE, RESERVED_SAVE_TO_CASE_TYPE = "commcare-user", "user-owner-mapping-case"


def _quoted(text):
    """The text between a pair of quotes around the whole of a value, as Vellum's SaveToCase reads a create's case
    type (``saveToCase.js``: ``/^(['"])(.*)\\1$/``), or None."""
    if len(text) >= 2 and text[0] in "'\"" and text[-1] == text[0] and not set(text) & JS_LINE_TERMINATORS:
        return text[1:-1]
    return None


def reserved_save_to_case_type(use, manifest):
    """``questions/savetocase-create-close-or-link-of-commcare-user-or-type-user``: a SaveToCase node whose case type
    is ``user-owner-mapping-case``, or ``commcare-user`` with a create, close or link, which Vellum
    marks as an error in ``saveToCase.js``'s ``case_type`` validation. A close on the actual worker record has its
    own boundary. The case type is the one Vellum reads: a create's quoted ``case_type`` calculate where one is
    written, else ``vellum:case_type``; a create whose ``case_type`` is an expression is no case type it checks."""
    form, element = _form_element(use)
    if form is None:
        return None
    if element.get(f"{{{VELLUM}}}role") != "SaveToCase" or element not in form.paths:
        return False
    case = element.find(f"{{{CASE}}}case")
    case_type = element.get(f"{{{VELLUM}}}case_type") or ""
    bind = form.bind(f"{form.paths[element]}/case/create/case_type")
    calculate = bind.get("calculate") if bind is not None else None
    if calculate:
        quoted = _quoted(calculate)
        if not quoted:
            return False  # an expression: the case type Vellum shows in its expression field, which it does not check
        case_type = quoted
    if case_type == RESERVED_SAVE_TO_CASE_TYPE:
        return True
    if case_type != USER_CASE_TYPE or case is None:
        return False
    return (
        any(case.find(f".//{{{CASE}}}{action}") is not None for action in ("create", "index"))
        or (case.find(f".//{{{CASE}}}close") is not None and not save_to_case_closes_worker_record(use, manifest))
    )



def save_to_case_closes_worker_record(use, manifest):
    """The authored block addresses the actual worker's record and can close it."""
    form, block = _form_element(use)
    if form is None:
        return None
    if block not in form.paths or block.get(f"{{{VELLUM}}}role") != "SaveToCase":
        return False
    if block.find(f"{{{CASE}}}case/{{{CASE}}}close") is None:
        return False
    bind = form.bind(f"{form.paths[block]}/case/@case_id")
    target = expression_tree(bind.get("calculate") or "") if bind is not None else None
    if target is None:
        return None
    worker = ("instance('casedb')/casedb/case[@case_type = 'commcare-user']"
              "[hq_user_id = instance('commcaresession')/session/context/userid]/@case_id")
    if target == expression_tree(worker):
        return True
    source = form.app_form[1] if form.app_form is not None else {}
    for load in (source.get("actions") or {}).get("load_update_cases") or []:
        if not isinstance(load, dict) or (load.get("auto_select") or {}).get("mode") != "usercase":
            continue
        tag = load.get("case_tag")
        if isinstance(tag, str) and target == expression_tree(f"instance('commcaresession')/session/data/case_id_{tag}"):
            return True
    return False

def _one_save_to_case_write(form, block, case, *, permit_fixed_text=False):
    update = case.find(f"{{{CASE}}}update")
    rows = _children(update) if update is not None else []
    names = [_local(node) for node in rows if _local(node) != "case_type"]
    if len(names) != 1:
        return None
    name, = names
    writer = form.bind(f"{form.paths[block]}/case/update/{name}")
    text = writer.get("calculate") if writer is not None else None
    path = expression_tree(text) if text else None
    if permit_fixed_text and path and path[0] == "text" and path[1]:
        block_bind = form.bind(form.paths[block])
        wrapper = block.getparent()
        wrapper_bind = form.bind(form.paths[wrapper]) if wrapper is not form.data_root else None
        if (len(rows) == 1
                and not {"type", "constraint", "relevant"}.intersection(writer.attrib)
                and (block_bind is None or block_bind.get("relevant") is None)
                and (wrapper_bind is None or wrapper_bind.get("relevant") is None)):
            return name, "string"
        return None
    if not path or path[:2] != ["path", "absolute"] or len(path[4]) != 2:
        return None
    if not all(step[0] == "child" and step[2] == 0 for step in path[4]):
        return None
    controls = form.question_controls(text)
    if not controls:
        return None
    source_bind = form.bind(text)
    declared = _data_type(source_bind.get("type", "string") if source_bind is not None else "string")
    # HQ routinely saves a Select One without a bind datatype. The XForm
    # control still supplies a single choice code, including on a retype.
    if declared == "string" and all(_local(control) == "select1" for control in controls):
        return name, "select1"
    return name, declared


def _guard_case_type_results(form, case_path, leaf, value, types):
    """A generated guard repeats its own block's type write and supplies a fallback
    when that leaf is skipped. Independent calculations retain all possible results."""
    create = f"{case_path}/create/case_type"
    update = f"{case_path}/update/case_type"
    expression = expression_tree(value)
    if expression and expression[0] == "path":
        reference = _anchored(expression, leaf)
        if reference in (["node", create], ["node", update]):
            return types.get(reference[1])

    independent = _case_type_results(core_xpath_tree(value))
    choice = _call_of(expression, "if", 3)
    bind = form.bind(update)
    if choice is None or update not in types or bind is None or not bind.get("relevant"):
        return independent
    test, changed, skipped = choice
    calculation = expression_tree(bind.get("calculate") or "")
    if calculation is None or test != expression_tree(bind.get("relevant")):
        return independent
    # A calculated type is copied from the main block, a literal is repeated.
    expected = calculation if calculation[0] == "text" else ["node", update]
    if _anchored(changed, leaf) != expected:
        return independent
    if (skipped[0] == "text" and len(skipped[1]) <= 255 and MENU_PAGE_CASE_TYPE.fullmatch(skipped[1])
            and skipped[1] not in RESERVED_CASE_TYPES and skipped[1] != "commcare-case-claim"):
        fallback = {skipped[1]}
    elif create in types and _anchored(skipped, leaf) == ["node", create]:
        fallback = types[create]
    else:
        return independent

    # Core's XPathIfFunc evaluates only the arm chosen by the test.
    if test == ["call", "false", []]:
        return fallback
    active = types[update]
    if test == ["call", "true", []]:
        return active
    return active | fallback if active is not None and fallback is not None else None


def _selected_case_type_writes(form, block, selected):
    """Read the transactions up to this writer in submission order. A create
    can replace an existing case. An authored ID can be the selected one,
    while a generated UUID and the worker's own record are separate."""
    opened = {_held_ref(step): step.get("value") for step in _load_setvalues(form)}
    worker = expression_tree("instance('casedb')/casedb/case[@case_type = 'commcare-user']"
                             "[hq_user_id = instance('commcaresession')/session/context/userid]/@case_id")
    ids = {}
    creates = set()
    types = {}
    writes = {}
    for previous in form.save_to_case:
        if previous is block:
            break
        case = previous.find(f"{{{CASE}}}case")
        if case is None:
            continue
        path = form.paths[previous]
        site = f"{path}/case/@case_id"
        create = case.find(f"{{{CASE}}}create") is not None
        bind = form.bind(site)
        target = expression_tree((bind.get("calculate") if bind is not None else None) or opened.get(site) or "")
        # A guard with a blank failure branch can only submit successfully
        # with the ID of its source block. Resolve the actual reference.
        branches = _call_of(target, "if", 3)
        actions = _children(case)
        guard = (branches and branches[2] == ["text", ""] and _local(previous).startswith("nova_guard_")
                 and [_local(child) for child in actions] == ["update"]
                 and [_local(child) for child in _children(actions[0])] == ["case_type"])
        ref = _anchored(branches[1] if guard else target, site)
        source = ref[1] if ref and ref[0] == "node" else None
        owner = source if guard and source in ids else site
        if owner != site or (not create and source in creates):
            identity = ids[source]
        elif target == selected:
            identity = "selected"
        elif (create and target == ["call", "uuid", []]) or (not create and target == worker):
            identity = "distinct"
        else:
            identity = "possible"
        ids[site] = identity
        if create:
            creates.add(site)
        if identity == "distinct":
            continue
        for action in ("create", "update"):
            change = case.find(f"{{{CASE}}}{action}/{{{CASE}}}case_type")
            if change is None:
                continue
            leaf = f"{path}/case/{action}/case_type"
            bind = form.bind(leaf)
            value = (bind.get("calculate") or "") if bind is not None else ""
            case_path = owner.removesuffix("/@case_id")
            if owner != site:
                types[leaf] = _guard_case_type_results(form, case_path, leaf, value, types)
            else:
                types[leaf] = _case_type_results(core_xpath_tree(value))
            # The create, its own update and its guards address one ID even
            # when whether that ID is the selected one is unknown.
            scope = form.node(case_path) if owner != site else change
            effects = writes.setdefault(owner, [])
            relevant = bind.get("relevant") if bind is not None else None
            if relevant is None or core_xpath_tree(relevant) == ("call", "true", ()):
                effects.clear()
            effects.append((scope, types[leaf], identity == "selected" and not form.in_repeat(path)))
    return [effect for effects in writes.values() for effect in effects]


def _selected_case_keeps_type(form, block, selected, menu):
    """Look back from this write for the last type the selected case must have.
    A skipped change has no effect. A possible change must agree with the menu,
    and a guaranteed change to the menu type supersedes all earlier changes."""
    case_type = menu["case_type"]
    restored = None
    for change, results, definite in reversed(_selected_case_type_writes(form, block, selected)):
        if restored is not None and _under(change, restored):
            continue
        # Shared groups must already apply for the opening-date write to run.
        # A separate group can suppress the change, as can the leaf itself.
        conditions = []
        for node in (change, *change.iterancestors()):
            if _under(block, node):
                break
            bind = form.bind(form.paths.get(node))
            if bind is not None and bind.get("relevant") is not None:
                conditions.append((node, core_xpath_tree(bind.get("relevant"))))
        if any(test == ("call", "false", ()) for _, test in conditions):
            continue
        if results != {case_type}:
            return False
        if definite:
            # If this optional group runs, the restore supersedes everything
            # earlier inside it. If skipped, none of those changes run either.
            restored = next((node for node, test in conditions if test != ("call", "true", ())), None)
            if restored is None:
                return True
    # HQ's suite_xml/sections/entries.py passes the additional types to the
    # case list even when there are no search prompts or default properties.
    search = menu.get("search_config")
    additional = search.get("additional_case_types") if isinstance(search, dict) else None
    return not isinstance(additional, list) or not any(
        isinstance(name, str) and name != case_type for name in additional
    )


def _single_opening_answer(form, question):
    """A root update crosses every row on the path to the input. Core keeps
    existing rows if a count falls, so every possible count must be zero or one."""
    if not form.in_repeat(question):
        return True
    # HQ appends the basic follow-up's preloads after the form's own
    # defaults. A case property can supply another count even when the
    # Hidden Value has a fixed default or a later fixed calculation.
    actions = _actions(form.app_form[1])
    preloaded = {
        _absolute(form, path)
        for name in ("case_preload", "usercase_preload")
        for path in (actions.get(name) or {}).get("preload") or {}
    }

    def single_ids(tree):
        args = _call_of(tree, "join", 2)
        # Core splits runs of spaces, dropping trailing empty selections.
        return bool(args and args[0] == ["text", " "] and args[1][0] == "text"
                    and " " not in args[1][1].rstrip(" "))

    def bounded(tree, context, seen):
        if not tree:
            return False
        if tree[0] == "number":
            return tree[1] in (0, 1)
        # A switch is a chain of if calls with its fallback at the end.
        branches = _call_of(tree, "if", 3)
        if branches:
            return all(bounded(branch, context, seen) for branch in branches[1:])
        # A query repeat can also name a calculated count of its captured IDs.
        ids = _call_of(tree, "count-selected", 1)
        path = ids[0] if ids else tree
        if path[0] != "path" or path[1] not in ("absolute", "relative", "call:current") or path[3]:
            return False
        target = _resolved("/" if path[1] == "absolute" else context, path[4])
        node = form.node(target)
        if (node is None or isinstance(node, tuple) or target in seen or target in preloaded
                or form.question_controls(target)):
            return False
        writes = [action for action in form.model.iter(f"{{{XFORMS}}}setvalue") if _held_ref(action) == target]
        calculation = _bind_text(form, node, "calculate")
        if ids:
            return not writes and bool(calculation) and single_ids(expression_tree(calculation))
        if writes:
            event = "jr-insert" if form.in_repeat(target) else "xforms-ready"
            if (len(writes) != 1 or not _default_value(form, writes[0], node) or writes[0].get("event") != event
                    or not bounded(expression_tree(writes[0].get("value")), target, seen | {target})):
                return False
        return bounded(expression_tree(calculation), target, seen | {target}) if calculation else bool(writes)

    for row in form.repeat_paths:
        if not question.startswith(row + "/"):
            continue
        node = form.node(row)
        if node is None or isinstance(node, tuple):
            return False
        if node in form.model_repeats:
            assignment = _iteration_ids(form, node)
            if assignment is None or not single_ids(expression_tree(assignment.get("value") or "")):
                return False
        elif node.getparent() not in form.model_repeats:
            for control in form.controls.get(row, ()):
                if _local(control) != "repeat":
                    continue
                count = control.get(f"{{{JAVAROSA}}}count")
                if ((control.get(f"{{{JAVAROSA}}}noAddRemove") or "").strip() != "true()"
                        or not count or not bounded(expression_tree(count), row, set())):
                    return False
    return True


def selected_case_opening_writer(use):
    """A Basic follow-up saves a question straight to the selected case's opening date.
    Vellum writes each block's properties separately (saveToCase.js::makeColumns),
    and Core's CaseXmlParser.updateCase reads date_opened by name. A hyphenated
    sibling changes the block's primary inventory entry, but leaves this write intact."""
    form, block = _form_element(use)
    if (form is None or form.app_form is None or block not in form.paths
            or block.get(f"{{{VELLUM}}}role") != "SaveToCase"):
        return None
    app, source = form.app_form
    menu = app.module_of(source)
    if (menu is None or menu.get("doc_type") != "Module" or source.get("doc_type") != "Form"
            or source.get("requires") != "case" or not menu.get("case_type")
            or menu["case_type"] in RESERVED_CASE_TYPES or menu["case_type"] == "commcare-case-claim"
            or _multi_select(menu)
            or block.get(f"{{{VELLUM}}}case_type") != menu["case_type"] or form.in_repeat(form.paths[block])):
        return None
    case = block.find(f"{{{CASE}}}case")
    if case is None or [_local(child) for child in _children(case)] != ["update"]:
        return None
    path = form.paths[block]
    target = form.bind(f"{path}/case/@case_id")
    selected = expression_tree("instance('commcaresession')/session/data/case_id")
    if target is None or selected is None or expression_tree(target.get("calculate") or "") != selected:
        return None
    update = case.find(f"{{{CASE}}}update")
    if (update is None or len(update.findall(f"{{{CASE}}}date_opened")) != 1
            or update.find(f"{{{CASE}}}case_type") is not None):
        return None
    if not _selected_case_keeps_type(form, block, selected, menu):
        return None
    leaf_path = f"{path}/case/update/date_opened"
    leaf = form.bind(leaf_path)
    if leaf is None or {"type", "constraint", "relevant"}.intersection(leaf.attrib):
        return None
    answer = expression_tree(leaf.get("calculate") or "")
    if (not answer or answer[0] != "path" or answer[1] not in ("absolute", "relative", "call:current")
            or answer[3] or _parent_after_name(answer)):
        return None
    # Core's Triggerable.apply evaluates the calculate from the bound leaf.
    # A direct answer can climb to the data root, then descend by name.
    context = "/" if answer[1] == "absolute" else leaf_path
    steps = answer[4]
    if (any(axis not in ("parent", "child") for axis, _, _ in steps)
            or sum(axis == "parent" for axis, _, _ in steps) >= context.count("/")):
        return None
    question = _resolved(context, steps)
    if question is None:
        return None
    controls = form.question_controls(question)
    if (form.node(question) is None or not controls or any(_local(control) != "input" for control in controls)
            or not _single_opening_answer(form, question)):
        return None
    bind = form.bind(question)
    declared = bind.get("type") if bind is not None else None
    if declared is None and any((control.get("appearance") or "").lower() in ("numeric", "numbers")
                                for control in controls):
        return None
    kind = _data_type(declared) if declared is not None else "string"
    if kind not in ("int", "integer", "string"):
        return None
    # XFormParser.typeMappings and Vellum's parser.js accept both integer spellings.
    hyphenated = any("-" in _local(row) for row in _children(update))
    return menu["case_type"], "int" if kind == "integer" else kind, hyphenated


def worker_record_save_to_case_shape(use):
    """An update-only worker block targeting the record selected from the case database: ``"condition"`` at the
    root under its own condition, ``"repeat"`` in the rows of one repeat and ``"nested"`` in the rows of a repeat
    inside another (a model iteration inside another repeat is left to that refused class); None for another
    shape."""
    form, block = _form_element(use)
    if (form is None or block not in form.paths or block.get(f"{{{VELLUM}}}role") != "SaveToCase"
            or block.get(f"{{{VELLUM}}}case_type") != "commcare-user"):
        return None
    case = block.find(f"{{{CASE}}}case")
    if case is None or [_local(node) for node in _children(case)] != ["update"]:
        return None
    path = form.paths[block]
    case_id = form.bind(f"{path}/case/@case_id")
    target = ("instance('casedb')/casedb/case[@case_type = 'commcare-user']"
              "[hq_user_id = instance('commcaresession')/session/context/userid]/@case_id")
    selected = expression_tree(target)
    if selected is None or case_id is None or expression_tree(case_id.get("calculate") or "") != selected:
        return None
    if form.in_repeat(path):
        # One repeat level a scope: a model iteration's container and the body repeat of its rows are one.
        containers = {form.paths[container] for container in form.model_repeats}
        levels = [
            repeat for repeat in form.repeat_paths
            if path.startswith(f"{repeat}/") and (repeat in containers or repeat.rsplit("/", 1)[0] not in containers)
        ]
        if any(container in levels and any(container.startswith(f"{outer}/") for outer in levels)
               for container in containers):
            # A model iteration inside another repeat is the refused class of its own row.
            return None
        parent = block.getparent()
        if _local(parent).startswith("nova_condition_"):
            guard = form.bind(form.paths[parent])
            if guard is None or not guard.get("relevant"):
                return None
            parent = parent.getparent()
        if _local(parent).startswith("nova_operations") and len(form.save_to_case) == 1:
            return "repeat" if len(levels) == 1 else "nested"
        return None
    parent = block.getparent()
    group = parent.getparent()
    if (group.getparent() is not form.data_root or not _local(group).startswith("nova_operations")
            or not _local(parent).startswith("nova_condition_") or len(form.save_to_case) != 1):
        return None
    guard = form.bind(form.paths[parent])
    return "condition" if guard is not None and guard.get("relevant") else None


def save_to_case_before_managed_registration(use, manifest):
    """A Basic parent creation is appended after authored case changes."""
    from proof.checks.xpath_tree import tree

    form, block = _form_element(use)
    if form is None:
        return None
    if block not in form.save_to_case:
        return False
    case = block.find(f"{{{CASE}}}case")
    if case is None:
        return False
    actions = {_local(child) for child in _children(case)}
    if "create" in actions or not actions.intersection({"update", "close"}):
        return False
    target = form.bind(f"{form.paths[block]}/case/@case_id")
    text = target.get("calculate") if target is not None else None
    match tree(text) if text is not None else None:
        case ("path", _, ("call", "instance", (("str", "commcaresession"),)), (
            ("step", "child", "session", ()), ("step", "child", "data", ()),
            ("step", "child", datum, ()),
        )) if datum.startswith("case_id_new_") and datum.endswith("_0"):
            pass
        case _:
            return False

    for earlier in form.save_to_case[:form.save_to_case.index(block)]:
        if earlier.find(f"{{{CASE}}}case/{{{CASE}}}create") is not None:
            return False
    for holder in (case, block, *block.iterancestors()):
        path = form.paths.get(holder)
        bind = form.bind(path) if path is not None else None
        relevant = bind.get("relevant") if bind is not None else None
        if relevant is not None and tree(relevant) == ("call", "false", ()):
            return False

    if form.app_form is None:
        return None
    app, source = form.app_form
    menu = app.module_of(source)
    return (
        menu is not None and menu.get("doc_type") == "Module" and source.get("doc_type") == "Form"
        and _requires(source) == "none" and _active(_actions(source).get("open_case"))
        and datum == f"case_id_new_{menu.get('case_type')}_0"
    )


def save_to_case_before_optional_own_update(use, *, worker=False):
    """An ordinary text update before Case Management saves the same property.
    A present blank answer can clear the value written by the earlier block."""
    form, block = _form_element(use)
    if form is None or form.app_form is None or block not in form.paths:
        return False
    app, source = form.app_form
    menu = app.module_of(source)
    if (menu is None or menu.get("doc_type") != "Module" or source.get("doc_type") != "Form"
            or source.get("requires") != "case"
            or ((menu.get("case_details") or {}).get("short") or {}).get("multi_select")
            or not menu.get("case_type")
            or block.get(f"{{{VELLUM}}}case_type") != ("commcare-user" if worker else menu["case_type"])
            or (block.getparent() is not form.data_root
                and block.getparent().getparent() is not form.data_root)):
        return False
    actions = source.get("actions") or {}
    if any((actions.get(action, {}).get("condition") or {}).get("type") != "never"
           for action in ("open_case", "close_case")):
        return False
    following = actions.get("usercase_update" if worker else "update_case") or {}
    condition = (following.get("condition") or {}).get("type")
    if condition not in (("always",) if worker else ("always", "if")):
        return False
    case = block.find(f"{{{CASE}}}case")
    if case is None or [_local(node) for node in _children(case)] != ["update"]:
        return False
    block_path = form.paths[block]
    parent = block.getparent()
    scopes = [form.bind(block_path), form.bind(f"{block_path}/case")]
    if parent is not form.data_root:
        scopes.append(form.bind(form.paths[parent]))
    if any(scope is not None and scope.get("relevant") is not None for scope in scopes):
        return False
    target = form.bind(f"{block_path}/case/@case_id")
    if target is None:
        return False
    path = expression_tree(target.get("calculate") or "")
    if worker:
        canonical = ("instance('casedb')/casedb/case[@case_type = 'commcare-user']"
                     "[hq_user_id = instance('commcaresession')/session/context/userid]/@case_id")
        if path is None or path != expression_tree(canonical):
            return False
    elif (not path or path[:2] != ["path", "instance:commcaresession"]
          or path[4] != [["child", part, 0] for part in ("session", "data", "case_id")]):
        return False
    managed = following.get("update") or {}
    leaves = _children(case.find(f"{{{CASE}}}update"))
    if any(_local(leaf) == "case_type" or _local(leaf) in SAVE_TO_CASE_RESERVED_UPDATE_KEYS for leaf in leaves):
        return False
    for leaf in leaves:
        row = managed.get(_local(leaf))
        question = row.get("question_path") if isinstance(row, dict) else None
        if not isinstance(question, str) or not question:
            continue
        writer = form.bind(form.paths[leaf])
        if writer is None or {"type", "constraint", "relevant"}.intersection(writer.attrib):
            continue
        answer = form.bind(question)
        controls = form.question_controls(question)
        if (answer is not None and _data_type(answer.get("type", "string")) == "string" and controls
                and all(_local(control) == "input" and "numeric" not in (control.get("appearance") or "").split()
                        for control in controls)):
            return True
    return False


def save_to_case_retype_property_types(use, *, required_date=False, optional_date=False):
    """The original and destination bind types for one same-property pair of
    direct question writes across a literal retype of its earlier sibling's
    freshly created case. Wider graphs need the typed reader's verdict."""
    form, block = _form_element(use)
    return _retype_property_types(form, block, required_date=required_date, optional_date=optional_date)


def save_to_case_conditionally_replaces_text_with_date(use):
    """A relevant flag on a new Date writer can leave the earlier text intact."""
    form, block = _form_element(use)
    if _retype_property_types(form, block) != ("string", "date"):
        return False
    case = block.find(f"{{{CASE}}}case")
    prop, _ = _one_save_to_case_write(form, block, case)
    writer = form.bind(f"{form.paths[block]}/case/update/{prop}")
    return writer is not None and bool(writer.get("relevant"))


def _create_label_given_way(block):
    """A create's saved ``vellum:case_type`` that its calculation, which is no
    quoted type, gives way to: blank, or any label in the case type grammar.
    HQ's form builder reads such a calculation in place of the label and
    clears it (``Vellum/src/saveToCase.js::parseBindElement``), and neither
    runtime reads it, so Nova keeps the label as saved; a label outside the
    grammar is the grammar class's."""
    label = block.get(f"{{{VELLUM}}}case_type")
    return label == "" or (label is not None and len(label) <= 255
                           and MENU_PAGE_CASE_TYPE.fullmatch(label) is not None)


def save_to_case_calculated_create_type(use):
    """The editor saves a computed type in the create's bound case_type leaf."""
    form, block = _form_element(use)
    if form is None or block not in form.paths or block.get(f"{{{VELLUM}}}role") != "SaveToCase":
        return False
    if not _create_label_given_way(block):
        return False
    bind = form.bind(f"{form.paths[block]}/case/create/case_type")
    if bind is None or not bind.get("calculate"):
        return False
    tree = expression_tree(bind.get("calculate"))
    if not tree or tree[:2] != ["call", "concat"] or not all(
        part[0] == "text" for part in tree[2]
    ):
        return False
    result = "".join(part[1] for part in tree[2])
    return bool(MENU_PAGE_CASE_TYPE.fullmatch(result)) and result not in RESERVED_CASE_TYPES


def _retype_property_types(form, block, *, required_date=False, optional_date=False):
    if form is None or block.get(f"{{{VELLUM}}}role") != "SaveToCase" or block not in form.paths:
        return None
    case = block.find(f"{{{CASE}}}case")
    if case is None or case.find(f"{{{CASE}}}create") is not None:
        return None
    location = form.paths[block]
    destination = form.bind(f"{location}/case/update/case_type")
    target = form.bind(f"{location}/case/@case_id")
    destination_type = _quoted(destination.get("calculate") or "") if destination is not None else None
    if not destination_type or target is None or not target.get("calculate"):
        return None
    path = expression_tree(target.get("calculate"))
    if not path or path[:2] != ["path", "call:current"] or len(path[4]) != 6:
        return None
    before, selected, after = path[4][:3], path[4][3], path[4][4:]
    if (before != [["parent", "node()", 0]] * 3 or selected[0] != "child" or selected[2] != 0
            or after != [["child", "case", 0], ["attribute", "case_id", 0]]):
        return None
    candidates = [node for node in block.itersiblings(preceding=True) if _local(node) == selected[1]]
    if len(candidates) != 1:
        return None
    earlier, = candidates
    if earlier.get(f"{{{VELLUM}}}role") != "SaveToCase" or earlier not in form.paths:
        return None
    prior = earlier.find(f"{{{CASE}}}case")
    source_type_bind = form.bind(f"{form.paths[earlier]}/case/create/case_type")
    source_type = _quoted(source_type_bind.get("calculate") or "") if source_type_bind is not None else None
    if prior is None or not source_type or source_type == destination_type or block.get(f"{{{VELLUM}}}case_type") != source_type:
        return None
    case_id = f"{form.paths[earlier]}/case/@case_id"
    if not any(
        node.get("ref") == case_id and node.get("event") == "xforms-ready"
        and expression_tree(node.get("value") or "") == ["call", "uuid", []]
        for node in _children(form.model) if _local(node) == "setvalue"
    ):
        return None
    source = _one_save_to_case_write(form, earlier, prior)
    final = _one_save_to_case_write(form, block, case)
    if source is None or final is None or source[0] != final[0]:
        return None
    types = source[1], final[1]
    if required_date or optional_date:
        root_group = block.getparent()
        if types != ("string", "date") or root_group.getparent() is not form.data_root:
            return None
        if ([_local(node) for node in _children(prior)] != ["create", "update"]
                or [_local(node) for node in _children(case)] != ["update"]):
            return None
        for holder in (root_group, earlier, block):
            bind = form.bind(form.paths[holder])
            if bind is not None and bind.get("relevant"):
                return None
        for action, node in (("create", earlier), ("update", block)):
            case_path = f"{form.paths[node]}/case"
            case_bind = form.bind(case_path)
            writer = form.bind(f"{case_path}/update/{final[0]}")
            if case_bind is not None and case_bind.get("relevant"):
                return None
            if writer is None or writer.get("relevant"):
                return None
            if action == "update":
                question = form.bind(writer.get("calculate"))
                if question is None:
                    return None
                required = question.get("required")
                if required_date and (required != "true()" or question.get("relevant")):
                    return None
                if optional_date and required not in (None, "false()"):
                    return None
    return types


def save_to_case_write_with_old_editor_type(use):
    """An unconditional Text update addresses a fresh case just retyped in its own root group."""
    form, block = _form_element(use)
    if (form is None or block not in form.paths or block.getparent().getparent() is not form.data_root
            or block.get(f"{{{VELLUM}}}role") != "SaveToCase"):
        return False
    case = block.find(f"{{{CASE}}}case")
    if case is None or [_local(child) for child in _children(case)] != ["update"]:
        return False
    written = _one_save_to_case_write(form, block, case)
    path = form.paths[block]
    if (written is None or written[1] != "string" or case.find(f"{{{CASE}}}update/{{{CASE}}}case_type") is not None
            or form.in_repeat(path)):
        return False
    target = form.bind(f"{path}/case/@case_id")
    writer = form.bind(f"{path}/case/update/{written[0]}")
    if (target is None or not target.get("calculate") or writer is None or writer.get("relevant")):
        return False
    placed = form.bind(path)
    if placed is not None and placed.get("relevant"):
        return False
    followed = expression_tree(target.get("calculate"))
    if followed is None:
        return False
    for previous in block.itersiblings(preceding=True):
        if previous not in form.paths or previous.get(f"{{{VELLUM}}}role") != "SaveToCase":
            continue
        previous_path = form.paths[previous]
        destination = form.bind(f"{previous_path}/case/update/case_type")
        selected = form.bind(f"{previous_path}/case/@case_id")
        if destination is None or selected is None or expression_tree(selected.get("calculate") or "") != followed:
            continue
        previous_bind = form.bind(previous_path)
        if previous_bind is not None and previous_bind.get("relevant"):
            return False
        return (block.get(f"{{{VELLUM}}}case_type") == previous.get(f"{{{VELLUM}}}case_type")
                and _retype_property_types(form, previous) == ("string", "string"))
    return False


def _case_type_results(expression):
    """Finite literal type results extracted independently from Core's XPath grammar."""
    match expression:
        case ("str", name):
            return {name}
        case ("call", "if", (_, one, other)):
            branches = (one, other)
        case ("call", "cond", args) if len(args) >= 3 and len(args) % 2 == 1:
            branches = (*args[1:-1:2], args[-1])
        case ("call", "coalesce", args) if args:
            branches = args
        case ("call", "concat", args):
            parts = [_case_type_results(arg) for arg in args]
            if any(part is None or len(part) != 1 for part in parts):
                return None
            return {"".join(next(iter(part)) for part in parts)}
        case _:
            return None
    results = [_case_type_results(branch) for branch in branches]
    return set().union(*results) if all(result is not None for result in results) else None


def a_direct_write_to_an_earlier_create_keeps_its_saved_type_label(use):
    """Resolve the saved ID and the finite types its preceding case changes can produce."""
    from proof.checks.xpath_tree import tree

    form, block = _form_element(use)
    if form is None or block not in form.paths or block.get(f"{{{VELLUM}}}role") != "SaveToCase":
        return False
    case = block.find(f"{{{CASE}}}case")
    if case is None or case.find(f"{{{CASE}}}create") is not None:
        return False

    def target_at(path):
        site = f"{path}/case/@case_id"
        bind = form.bind(site)
        tree = expression_tree(bind.get("calculate") or "") if bind is not None else None
        if tree is None or tree[0] != "path" or tree[3]:
            return None
        if tree[1] == "absolute":
            return _resolved("/", tree[4])
        if tree[1] in ("call:current", "relative"):
            return _resolved(site, tree[4])
        return None

    target = target_at(form.paths[block])
    if target is None:
        return False
    actual = None
    created = False
    for preceding in form.data_root.iter():
        if preceding is block:
            break
        path = form.paths.get(preceding)
        if path is None or preceding.get(f"{{{VELLUM}}}role") != "SaveToCase":
            continue
        case_path = f"{path}/case"
        if f"{case_path}/@case_id" == target:
            create = form.bind(f"{case_path}/create/case_type")
            if create is not None:
                actual = _case_type_results(tree(create.get("calculate") or ""))
                created = True
        if created and (f"{case_path}/@case_id" == target or target_at(path) == target):
            update = form.bind(f"{case_path}/update/case_type")
            if update is not None:
                placement_guards = [form.bind(key) for key in (path, case_path)]
                unconditional = not update.get("relevant") and not any(
                    guard is not None and guard.get("relevant") for guard in placement_guards
                )
                changed = _case_type_results(tree(update.get("calculate") or ""))
                if unconditional:
                    actual = changed
                else:
                    actual = actual | changed if actual is not None and changed is not None else None
    return created and actual is not None and block.get(f"{{{VELLUM}}}case_type") not in actual


# Binds -------------------------------------------------------------------------------


def _bind(use):
    """The bind a use sits on (its element or one of its attributes), with its form and the node its nodeset names
    (None where it names none)."""
    form, element = _form_element(use)
    if form is None or _local(element) != "bind" or element.getparent() is not form.model:
        return form, None, None
    if not (element.get("nodeset") or "").strip():
        return form, None, None
    return form, element, form.node(element.get("nodeset"))


def relevance_on_save_to_case(use, manifest):
    """``questions/relevance-bound-on-the-savetocase-node-itself``: a bind ``relevant`` on a SaveToCase node, which
    Vellum discards (``saveToCase.js``: its ``getBindList`` writes the node's own binds)."""
    form, bind, node = _bind(use)
    if bind is None:
        return None if form is None else False
    return node is not None and not isinstance(node, tuple) and node.get(f"{{{VELLUM}}}role") == "SaveToCase"


def ambiguous_save_to_case_name(use, manifest):
    """A case name reads a whole repeated answer without an enclosing row.

    A worker controls the repeat either directly or with the answer to its
    count question. A generated count of one is not evidence of ambiguity.
    """
    if use.key != "xform:model/bind@calculate":
        return None
    form, bind, target = _bind(use)
    if bind is None or target is None or isinstance(target, tuple):
        return None if form is None else False
    held = form.holder(target)
    if held is None or held[0] != "save-to-case":
        return False
    if target is not held[1].find(f"{{{CASE}}}case/{{{CASE}}}create/{{{CASE}}}case_name"):
        return False
    source = (bind.get("calculate") or "").strip()
    if not source.startswith("/") or not form.question_controls(source):
        return False
    counts = dict(form.counted_repeats)
    for repeat in form.repeat_paths:
        if not source.startswith(repeat + "/") or form.paths[held[1]].startswith(repeat + "/"):
            continue
        count = counts.get(repeat)
        if count is None:
            if form.node(repeat) not in form.model_repeats:
                return True
        elif form.question_controls(count):
            count_bind = form.bind(count)
            if count_bind is not None and not count_bind.get("calculate"):
                return True
    return False


def required_in_save_to_case(use, manifest):
    """A required bind on an element of a Save to Case block. The normal
    required bind on a question supplying the value is a different use.
    """
    if use.key != "xform:model/bind@required":
        return None
    form, bind, node = _bind(use)
    if bind is None or node is None or isinstance(node, tuple):
        return None if form is None else False
    held = form.holder(node)
    return held is not None and held[0] == "save-to-case"


def constraint_in_save_to_case(use, manifest):
    """``questions/constraint-on-savetocase-case-leaves``: a bind ``constraint`` on a node inside a SaveToCase node's
    case block, which Vellum drops (its SaveToCase writes no constraint)."""
    form, bind, node = _bind(use)
    if bind is None or node is None:
        return None if form is None else False
    element = _target_element(node)
    held = form.holder(element)
    return held is not None and held[0] == "save-to-case" and (held[1] is not element or isinstance(node, tuple))


def live_create_id(use, manifest):
    """``questions/create-case-id-live-calculate-outside-a-repeat``: a bind ``calculate`` on the ``@case_id`` of a
    SaveToCase node that creates its case outside any repeat, which Vellum rewrites to a load-time setvalue
    (``saveToCase.js::getSetValues``)."""
    form, bind, node = _bind(use)
    if bind is None:
        return None if form is None else False
    if not isinstance(node, tuple) or node[1] != "case_id":
        return False
    case = node[0]
    holder = case.getparent()
    if case.tag != f"{{{CASE}}}case" or holder is None or holder.get(f"{{{VELLUM}}}role") != "SaveToCase":
        return False
    return _creates(holder) and not form.in_repeat(form.paths[holder])




def keyed_repeat_beside_root_close(use):
    """A keyed repeat create and an earlier close can reach the same existing case."""
    form, block = _form_element(use)
    if (form is None or block not in form.paths or block.get(f"{{{VELLUM}}}role") != "SaveToCase"
            or not form.in_repeat(form.paths[block])):
        return False
    case = block.find(f"{{{CASE}}}case")
    if case is None or [_local(child) for child in _children(case)] != ["create"]:
        return False
    case_id = form.bind(f"{form.paths[block]}/case/@case_id")
    if case_id is None:
        return False
    calc = expression_tree(case_id.get("calculate") or "")
    if not calc or calc[:2] != ["call", "if"] or len(calc[2]) != 3:
        return False
    result = calc[2][1]
    if result[:2] != ["call", "concat"] or len(result[2]) != 2:
        return False
    prefix, key = result[2]
    if (prefix[0] != "text" or not prefix[1].startswith("nova-case-v1:")
            or key[:2] != ["path", "call:current"]):
        return False
    key_path = key[2]
    guard = f"if(string-length({key_path}) > 0 and string-length({key_path}) <= 205, concat('{prefix[1]}', {key_path}), '')"
    if calc != expression_tree(guard):
        return False
    case_type = block.get(f"{{{VELLUM}}}case_type")
    if not case_type or not MENU_PAGE_CASE_TYPE.fullmatch(case_type):
        return False
    created_type = form.bind(f"{form.paths[block]}/case/create/case_type")
    if created_type is None or _quoted(created_type.get("calculate") or "") != case_type:
        return False
    create_branch = block
    while create_branch.getparent() is not form.data_root:
        create_branch = create_branch.getparent()
    for root_group in _children(form.data_root):
        if root_group is create_branch:
            break
        for close in _children(root_group):
            closed_type = close.get(f"{{{VELLUM}}}case_type")
            if (close.get(f"{{{VELLUM}}}role") != "SaveToCase"
                    or not closed_type or not MENU_PAGE_CASE_TYPE.fullmatch(closed_type)
                    or form.in_repeat(form.paths[close])):
                continue
            closed_case = close.find(f"{{{CASE}}}case")
            if closed_case is None or [_local(child) for child in _children(closed_case)] != ["close"]:
                continue
            bind = form.bind(f"{form.paths[close]}/case/@case_id")
            if bind is None:
                continue
            target = expression_tree(bind.get("calculate") or "")
            for answer in _children(form.data_root):
                source = form.bind(form.paths[answer])
                if source is None or source.get("type") not in ("string", "xsd:string"):
                    continue
                expected = (
                    f"instance('casedb')/casedb/case[@case_id = {form.paths[answer]} "
                    f"and @case_type = '{closed_type}']/@case_id"
                )
                if target == expression_tree(expected):
                    return True
    return False


def save_to_case_shared_whole_number_key(use):
    """An authored create uses the guarded absolute path of an outer xsd:int answer."""
    form, block = _form_element(use)
    if (form is None or block not in form.paths
            or block.get(f"{{{VELLUM}}}role") != "SaveToCase" or not _creates(block)
            or not form.in_repeat(form.paths[block])):
        return False
    bind = form.bind(f"{form.paths[block]}/case/@case_id")
    if bind is None:
        return False
    tree = expression_tree(bind.get("calculate") or "")
    if not tree or tree[:2] != ["call", "if"] or len(tree[2]) != 3:
        return False
    result = tree[2][1]
    if result[:2] != ["call", "concat"] or len(result[2]) != 2:
        return False
    prefix, key = result[2]
    if (prefix[0] != "text"
            or not re.fullmatch(r"nova-case-v1:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:", prefix[1])):
        return False
    for path in form.nodes:
        if form.in_repeat(path) or expression_tree(path) != key:
            continue
        source = form.bind(path)
        if source is None or source.get("type", "").rsplit(":", 1)[-1] != "int":
            return False
        guard = f"if(string-length({path}) > 0 and string-length({path}) <= 205, concat('{prefix[1]}', {path}), '')"
        return tree == expression_tree(guard)
    return False


def _conjuncts(tree):
    """The operands of a chain of ``and`` in an expression tree (``expression_tree``), or the tree itself."""
    if isinstance(tree, list) and tree[:2] == ["binary", "and"]:
        return [*_conjuncts(tree[2]), *_conjuncts(tree[3])]
    return [tree]


def _requires_text(check, context, path):
    """Whether ``check``, read at ``context``, holds only where the node at ``path`` holds text:
    ``string-length(<the node>) > 0``, ``>= 1`` or ``!= 0``."""
    if not isinstance(check, list) or check[0] != "binary" or check[1] not in (">", ">=", "!="):
        return False
    _, op, length, limit = check
    if limit[:1] != ["number"] or float(limit[1]) != (1 if op == ">=" else 0):
        return False
    return (
        isinstance(length, list)
        and length[:2] == ["call", "string-length"]
        and len(length[2]) == 1
        and _anchored(length[2][0], context) == ["node", path]
    )


def _relevance_holders(form, element):
    """The nodes at and above ``element`` in the main instance whose bind carries a ``relevant``, each with that
    condition's tree (``expression_tree``): where any is false, Core leaves ``element`` out of the submission."""
    found = {}
    while element is not None and element in form.paths:
        bind = form.bind(form.paths[element])
        if bind is not None and bind.get("relevant"):
            found[element] = expression_tree(bind.get("relevant"))
        element = element.getparent()
    return found


def conditioned_aliased_create_owner(use, manifest):
    """``questions/savetocase-owner-condition-on-an-aliased-create``: a condition other than ``true()`` on a Save to
    Case create's owner row, beside another Save to Case block that is sent where the owner is left out and whose
    case ID is then blank: ``if(<checks>, <case id>, '')`` with ``string-length(<the owner>) > 0`` among the checks
    joined by ``and``, as HQ's form builder keeps a text guard Nova wrote before the owner had its condition, or as
    any author writes one. Where the owner is left out that block goes with a blank case ID, and Core refuses the
    submission (``CaseXmlParserUtil.validateMandatoryProperty``; ``proof/editors/test_remaining_save_to_case.py::
    test_existing_case_with_conditional_create_owner_and_saved_owner_guard``), whatever the create's own case ID.

    The block is sent where the owner is left out when every condition that can leave the block out also stands
    above the owner (the same node, so the create is never sent without it), and the owner's own condition and
    the conditions above it are not all among the block's (compared as written): otherwise the block is left out
    with the owner and no blank case ID is sent, or the form says nothing either way, and the owner's condition
    is not this class. Both are the reader's test (``saveToCase.ts::ownerLeftOutBesideRequiringBlock``). A guard
    that skips the owner's check where the condition is false (Nova's own print) or no such block at all leaves
    the condition one Nova holds (``proof/editors/test_save_to_case_owner_condition.py``)."""
    form, bind, node = _bind(use)
    if form is None:
        return None
    if bind is None or node is None or isinstance(node, tuple) or not bind.get("relevant"):
        return False
    create = node.getparent()
    if node.tag != f"{{{CASE}}}owner_id" or create is None or create.tag != f"{{{CASE}}}create":
        return False
    case = create.getparent()
    holder = case.getparent() if case is not None else None
    if holder is None or holder.get(f"{{{VELLUM}}}role") != "SaveToCase" or holder not in form.paths:
        return False
    condition = expression_tree(bind.get("relevant"))
    if condition == ["call", "true", []]:
        return False
    owner = f"{form.paths[holder]}/case/create/owner_id"
    above_owner = _relevance_holders(form, create)
    owner_needs = [*_conjuncts(condition), *(part for tree in above_owner.values() for part in _conjuncts(tree))]
    for block, path in form.paths.items():
        if block is holder or block.get(f"{{{VELLUM}}}role") != "SaveToCase":
            continue
        block_id = f"{path}/case/@case_id"
        target = form.bind(block_id)
        tree = expression_tree((target.get("calculate") or "") if target is not None else "")
        if not (
            isinstance(tree, list)
            and tree[:2] == ["call", "if"]
            and len(tree[2]) == 3
            and tree[2][2] == ["text", ""]
            and any(_requires_text(check, block_id, owner) for check in _conjuncts(tree[2][0]))
        ):
            continue
        block_case = next((child for child in _children(block) if child.tag == f"{{{CASE}}}case"), block)
        above_block = _relevance_holders(form, block_case)
        if not set(above_block) <= set(above_owner):
            continue
        block_needs = [part for tree in above_block.values() for part in _conjuncts(tree)]
        if all(part in block_needs for part in owner_needs):
            continue
        return True
    return False


def save_to_case_calculates_create_type(use):
    """A Save to Case create's working type is calculated independently of its editor label."""
    form, block = _form_element(use)
    if (form is None or block not in form.paths or block.get(f"{{{VELLUM}}}role") != "SaveToCase"
            or not _create_label_given_way(block)):
        return False
    path = f"{form.paths[block]}/case/create/case_type"
    bind = form.bind(path)
    if bind is None:
        return False
    expression = expression_tree(bind.get("calculate") or "")
    return bool(expression and expression[0] != "text")


def guarded_save_to_case_type_choice(use):
    """The two-output create with a following text guard on the fresh case."""
    form, element = _form_element(use)
    if form is not None and element.get(f"{{{VELLUM}}}role") == "SaveToCase" and element in form.paths:
        type_path = f"{form.paths[element]}/case/create/case_type"
        bind, node = form.bind(type_path), form.node(type_path)
    else:
        form, bind, node = _bind(use)
    if form is None or bind is None or node is None or isinstance(node, tuple) or node.tag != f"{{{CASE}}}case_type":
        return None
    create = node.getparent()
    case = create.getparent()
    block = case.getparent()
    if (create.tag != f"{{{CASE}}}create" or case.tag != f"{{{CASE}}}case"
            or block.get(f"{{{VELLUM}}}role") != "SaveToCase"
            or not _create_label_given_way(block) or form.in_repeat(form.paths[block])):
        return None
    calculation = expression_tree(bind.get("calculate") or "")
    if not calculation or calculation[:2] != ["call", "if"] or len(calculation[2]) != 3:
        return None
    _, primary, other = calculation[2]
    if primary[0] != "text" or other[0] != "text" or primary == other:
        return None
    if any(not MENU_PAGE_CASE_TYPE.fullmatch(value[1]) or value[1] in RESERVED_CASE_TYPES
           for value in (primary, other)):
        return None
    block_path = f"{form.paths[block]}/case"
    if not any(step.get("ref") == f"{block_path}/@case_id" and step.get("event") == "xforms-ready"
               and expression_tree(step.get("value") or "") == ["call", "uuid", []]
               for step in form.model.findall(f"{{{XFORMS}}}setvalue")):
        return None
    name = _local(block)
    guard = block.getnext()
    if (guard is None or _local(guard) != f"nova_guard_{name}_text"
            or guard.get(f"{{{VELLUM}}}role") != "SaveToCase"):
        return None
    guard_path = f"{form.paths[guard]}/case"
    target = form.bind(f"{guard_path}/@case_id")
    final_type = form.bind(f"{guard_path}/update/case_type")
    if target is None or final_type is None:
        return None
    sibling = f"current()/../../../{name}/case"
    case_name = f"{sibling}/create/case_name"
    owner = f"{sibling}/create/owner_id"
    expected_target = (
        f"if(string-length({case_name}) > 0 and string-length({case_name}) <= 255 and"
        f" string-length({owner}) > 0 and string-length({owner}) <= 255, {sibling}/@case_id, '')"
    )
    if expression_tree(target.get("calculate") or "") != expression_tree(expected_target):
        return None
    chosen = expression_tree(final_type.get("calculate") or "")
    if guard.get(f"{{{VELLUM}}}case_type") == primary[1] and chosen == primary:
        return "restore"
    selected = f"current()/../../../../{name}/case/create/case_type"
    if chosen != expression_tree(selected) or form.app_form is None:
        return None
    app, _ = form.app_form
    declared = {module.get("case_type") for module in app.modules}
    if primary[1] in declared and other[1] in declared and guard.get(f"{{{VELLUM}}}case_type") == "":
        return "declared"
    if (guard.get(f"{{{VELLUM}}}case_type") == primary[1]
            and block.getparent().getparent() is form.data_root):
        return "chosen-primary-label"
    return None


# Java's ``String.trim()``: the code units Core removes from each end of a case's owner (``CaseXmlParser.updateCase``).
JAVA_TRIMMED = "".join(chr(unit) for unit in range(0x21))


def _blank_owner_text(calculate):
    """Whether an owner row's calculation is text that is blank once trimmed, on every submission: a quoted
    literal, bare or in Nova's own trim (``replace(<literal>, <pattern>, '')``)."""
    tree = expression_tree(calculate or "")
    if tree is not None and tree[0] == "call" and tree[1] == "replace" and tree[2]:
        tree = tree[2][0]
    return tree is not None and tree[0] == "text" and tree[1].strip(JAVA_TRIMMED) == ""


def _anchored(tree, context):
    """An expression tree with each location path from the document's root, the context node or ``current()``
    replaced by ``["node", <the node path it names from context>]`` (``_resolved``), so that expressions of two
    binds compare by the nodes they read; a path ``_resolved`` cannot follow is kept as it is."""
    if not isinstance(tree, list):
        return tree
    if tree[:1] == ["path"] and tree[1] in ("absolute", "relative", "call:current") and not tree[3]:
        resolved = _resolved("/" if tree[1] == "absolute" else context, tree[4])
        if resolved is not None:
            return ["node", resolved]
    return [_anchored(part, context) for part in tree]


def _replaced(tree, hole, value):
    """``tree`` with each subtree equal to ``hole`` replaced by ``value``."""
    if tree == hole:
        return value
    if not isinstance(tree, list):
        return tree
    return [_replaced(part, hole, value) for part in tree]


def _later_owner_guard_holds(form, holder, bind):
    """Whether Nova's text guard beside a create with a later owner, where the block's parent holds one
    (``nova_guard_<name>_text``, as the allocator names it), is one Nova's emitter writes for it
    (``caseOps.ts``: the guard's case id is the create's only where each text the guard checks is 1 to 255
    characters): ``if(<checks>, current()/../../../<name>/case/@case_id, '')``, whose checks are the create's
    name and, where the create holds one, its own owner, led by the later owner's under its condition,
    ``(not(<condition>) or <the later owner is 1 to 255 characters>)``, where Nova checks it (the reader's
    ``laterOwnerGuardIsHeld``) and with no such check where the row is the form builder's own answer. Any other
    guard is no print of the create, which the reader files as a block outside Nova's shape. True where no
    guard stands beside the block."""
    name = _local(holder)
    allocated = re.compile(rf"nova_guard_{re.escape(name)}_text(?:_[1-9][0-9]*)?")
    parent = holder.getparent()
    guard = next(
        (sibling for sibling in _children(parent) if sibling is not holder and allocated.fullmatch(_local(sibling))),
        None,
    )
    if guard is None:
        return True
    if guard not in form.paths:
        return False
    guard_id = f"{form.paths[guard]}/case/@case_id"
    target = form.bind(guard_id)
    actual = expression_tree((target.get("calculate") or "") if target is not None else "")
    if actual is None:
        return False
    sibling = f"current()/../../../{name}/case"

    def text_bound(path):
        return f"string-length({path}) > 0 and string-length({path}) <= 255"

    create = holder.find(f"{{{CASE}}}case/{{{CASE}}}create")
    checks = [text_bound(f"{sibling}/create/case_name")]
    if create is not None and create.find(f"{{{CASE}}}owner_id") is not None:
        checks.append(text_bound(f"{sibling}/create/owner_id"))
    hole = "/nova_later_owner_condition"
    unchecked = expression_tree(f"if({' and '.join(checks)}, {sibling}/@case_id, '')")
    checked = expression_tree(
        f"if((not({hole}) or {text_bound(sibling + '/update/owner_id')}) and {' and '.join(checks)},"
        f" {sibling}/@case_id, '')"
    )
    condition = expression_tree(bind.get("relevant") or "")
    if unchecked is None or checked is None or condition is None:
        return False
    # The emitter prints the row's condition again at the guard's case id, so each expression is compared by
    # the nodes it reads from its own bind's node.
    anchored = _anchored(actual, guard_id)
    relocated = _replaced(
        _anchored(checked, guard_id),
        ["node", hole],
        _anchored(condition, f"{form.paths[holder]}/case/update/owner_id"),
    )
    return anchored == _anchored(unchecked, guard_id) or (
        anchored == relocated and not _blank_owner_text(bind.get("calculate"))
    )


def later_owner_on_create(use):
    """``questions/savetocase-guarded-owner-after-fresh-create``: the condition on a later owner, the
    ``update/owner_id`` row of a Save to Case block that also creates its case, whatever the create's case id,
    scope or neighbours. HQ's form builder keeps the row as a create property beside the create's own owner
    (``saveToCase.js::parseBindElement``, ``getBindList``), and the block applies its create, then its update.
    An unguarded update can clear the owner. A guard requiring this owner to be nonblank conflicts
    with a fixed blank. A guard Nova cannot reproduce also fails ``_later_owner_guard_holds``."""
    form, bind, node = _bind(use)
    if form is None or bind is None or node is None or isinstance(node, tuple):
        return False
    update = node.getparent()
    if node.tag != f"{{{CASE}}}owner_id" or update is None or update.tag != f"{{{CASE}}}update":
        return False
    if not bind.get("relevant") or not bind.get("calculate"):
        return False
    case = update.getparent()
    holder = case.getparent() if case is not None else None
    return (
        holder is not None
        and holder.get(f"{{{VELLUM}}}role") == "SaveToCase"
        and holder.get(f"{{{VELLUM}}}case_type") != USER_CASE_TYPE
        and case.find(f"{{{CASE}}}create") is not None
        and _later_owner_guard_holds(form, holder, bind)
    )


def _savetocase_index_at(use):
    form, element = _data_node(use)
    if form is None or element is None:
        return form, None, None
    holder = form.holder(element)
    if holder is None or holder[0] != "save-to-case":
        return form, None, None
    case = holder[1].find(f"{{{CASE}}}case")
    if case is None:
        return form, None, None
    return form, case, case.find(f"{{{CASE}}}index")


def index_name_adds_action(use, manifest):
    form, case, index = _savetocase_index_at(use)
    if form is None:
        return None
    return index is not None and any(
        index.find(f"{{{CASE}}}{action}") is not None and case.find(f"{{{CASE}}}{action}") is None
        for action in ("create", "close")
    )


def index_period_loses_bind(use, manifest):
    form, _, index = _savetocase_index_at(use)
    if form is None:
        return None
    return index is not None and any("." in _local(link) for link in index)


def unicode_index_name_loses_bind(use, manifest):
    """A valid, unprefixed XML name outside Vellum's ASCII index bind matcher.
    Periods, absent action names and reserved editor names have distinct rows."""
    form, _, index = _savetocase_index_at(use)
    if form is None:
        return None
    if index is None:
        return False
    for link in _children(index):
        name = _local(link)
        if link.tag != f"{{{CASE}}}{name}" or link.prefix is not None or "." in name or name.isascii():
            continue
        bind = form.bind(form.paths.get(link))
        if bind is not None and (bind.get("calculate") or "").strip():
            return True
    return False


# The body controls a question shows (XFormParser's question handlers; a group or repeat is no question Vellum
# offers a Calculate Condition on).
SHOWN_CONTROLS = frozenset({"input", "secret", "select", "select1", "trigger", "upload", "range"})


def calculate_on_shown_question(use, manifest):
    """``questions/bind-calculate-on-a-visible-question``: a bind ``calculate`` on a node a body question control
    names, a Calculate Condition Vellum shows only where it is already present (``visible_if_present``)."""
    form, bind, node = _bind(use)
    if bind is None:
        return None if form is None else False
    return any(_local(control) in SHOWN_CONTROLS for control in form.controls.get(bind.get("nodeset").strip(), ()))


def attribute_bind_no_plugin_owns(use, manifest):
    """``questions/bind-on-an-attribute-path-not-owned-by-a-plugin-…``: a bind on an attribute of the main instance
    outside a SaveToCase node and a model iteration, which Vellum discards ("Bind Node … will be discarded",
    ``parser.js::parseBindElement``: no question holds the path). A nodeset naming no node is not placed here."""
    form, bind, node = _bind(use)
    if bind is None:
        return None if form is None else False
    if node is None:
        return None
    if not isinstance(node, tuple):
        return False
    owner = node[0]
    held = form.holder(owner)
    if held is not None and held[0] == "save-to-case":
        return False
    parent = owner.getparent()
    return not (owner in form.model_repeats or (_local(owner) == "item" and parent in form.model_repeats))


def validation_on_hidden_value(use, manifest):
    """Vellum's DataBindOnly has no constraintAttr. Only a bodyless authored leaf is that question."""
    form, bind, node = _bind(use)
    if form is None:
        return None
    if bind is None or node is None or isinstance(node, tuple) or use.at.attribute != "constraint":
        return False
    return (
        node in form.vellum_nodes
        and form.vellum_nodes[node] is None
        and not _children(node)
        and not form.question_controls(bind.get("nodeset"))
    )


def bind_on_data_root(use, manifest):
    """``questions/bind-whose-path-names-the-data-root-itself-data-data-or-a``: a bind whose nodeset names the data
    root itself, which Core applies to the root (``XFormParser.getAbsRef`` resolves a relative path from it), so its
    ``relevant`` hides the whole form: ``/data``, or the spellings ``/data/.``, ``.`` and ``./.``, which name the
    root and no node here. Any other nodeset that names no node here is not settled by the export alone."""
    form, bind, node = _bind(use)
    if bind is None:
        return None if form is None else False
    if node is not None:
        return node is form.data_root
    root = form.paths.get(form.data_root)
    return True if bind.get("nodeset").strip() in {f"{root}/.", ".", "./."} else None


def second_default(use, manifest):
    """``questions/a-second-default-setvalue-on-one-question``: a setvalue Vellum reads as a question's Default
    Value after another one on the same question, of which its parser keeps only one (``parser.js::parseSetValue``,
    each one replacing the question's ``defaultValue``)."""
    form, setvalue = _setvalue(use)
    if form is None:
        return None
    if setvalue is None:
        return False  # an event on another element of the form, no setvalue
    target = _target(form, setvalue)
    if target is None:
        return _unplaced_target(form, setvalue)
    if not _default_value(form, setvalue, target):
        return False
    for other in form.model.iterfind(f"{{{XFORMS}}}setvalue"):
        if other is setvalue:
            return False
        held = _target(form, other)
        if held is not None and held == target and _default_value(form, other, held):
            return True
    return False


def order_a_save_changes(use, manifest):
    """``questions/default-setvalues-in-an-order-a-save-in-the-form-builder-changes``: a setvalue Vellum reads as a
    question's Default Value that stands, among the defaults of its event, in another order than its question stands
    in the data tree, beside a default it reads or that reads it: a save writes each question's default in data-tree
    order (``writer.js::createSetValues``), which changes what the reading default finds when the form loads
    (``ActionController.java::triggerActionsFromEvent`` runs one event's actions in the model's order). None where a
    value of such a pair reads the form's nodes in a way ``_tree_reads`` does not place."""
    form, setvalue = _setvalue(use)
    if form is None:
        return None
    if setvalue is None:
        return False  # an event on another element of the form, no setvalue
    target = _target(form, setvalue)
    if target is None:
        return _unplaced_target(form, setvalue)
    if not _default_value(form, setvalue, target):
        return False
    tree_order = {element: index for index, element in enumerate(form.data_root.iter())}
    model = list(form.model.iterfind(f"{{{XFORMS}}}setvalue"))
    mine = _target_element(target)
    my_path = form.paths.get(mine)
    my_reads = _tree_reads(form, setvalue.get("value") or "", my_path)
    unsure = False
    for other in model:
        if other is setvalue or other.get("event") != setvalue.get("event"):
            continue
        held = _target(form, other)
        if held is None or not _default_value(form, other, held):
            continue
        theirs = _target_element(held)
        if (model.index(other) < model.index(setvalue)) == (tree_order.get(theirs, 0) < tree_order.get(mine, 0)):
            continue
        their_path = form.paths.get(theirs)
        their_reads = _tree_reads(form, other.get("value") or "", their_path)
        if my_reads is None or their_reads is None:
            unsure = True
            continue
        if their_path in my_reads or my_path in their_reads:
            return True
    return None if unsure else False


def data_root_ui_version(use, manifest):
    """``questions/data-root-uiversion-other-than-1-or-absent``: the main instance's data root without a
    ``uiVersion`` of ``1`` (none, or another), which a Vellum save writes as ``1`` (``parser.js``, ``writer.js``)."""
    form, element = _form_element(use)
    if form is None:
        return None
    if element is not form.data_root:
        return False
    return element.get("uiVersion") != "1"


def _resolve_hashtags(form, tree):
    """A required condition's structure with each hashtag replaced by the structure of the XPath Vellum reads it
    as (``_hashtag_path``), or None where one is not placed."""
    kind = tree[0]
    if kind == "hashtag":
        return _hashtag_path(form, tree[1])
    if kind == "binary":
        sides = [_resolve_hashtags(form, side) for side in tree[2:]]
        return None if None in sides else ["binary", tree[1], *sides]
    if kind == "negative":
        operand = _resolve_hashtags(form, tree[1])
        return None if operand is None else ["negative", operand]
    if kind == "call":
        arguments = [_resolve_hashtags(form, argument) for argument in tree[2]]
        return None if None in arguments else ["call", tree[1], arguments]
    if kind == "path":
        predicates = [_resolve_hashtags(form, predicate) for predicate in tree[3]]
        return None if None in predicates else ["path", tree[1], tree[2], predicates, tree[4]]
    return tree


def _hashtag_path(form, hashtag):
    """The structure of the XPath Vellum reads a hashtag as (``xpath.js::hashtagToXPath``: the form's hashtag map,
    else its prefix's transform), a location path; None where it reads it as none, or as no path (Vellum then
    writes the hashtag itself, or text this does not compare). The map holds each question's own
    (``Form.mug_hashtags``), over the head's ``vellum:hashtags``; a transform appends the hashtag's last segment to
    its prefix's XPath (``vellum:hashtagTransforms``; Vellum splits a hashtag at its last ``/``)."""
    path = form.mug_hashtags.get(hashtag)
    if path is not None:
        steps = [["child", name, 0] for name in path.split("/") if name]
        return ["path", "absolute", path, [], steps]
    mapped, prefixes = form.vellum_hashtags
    text = mapped.get(hashtag)
    if not (isinstance(text, str) and text):
        prefix, _, segment = hashtag.rpartition("/")
        value = prefixes.get(f"{prefix}/")
        text = value + segment if isinstance(value, str) and segment else None
    tree = form.tree(text)
    return tree if tree is not None and tree[0] == "path" else None


def required_condition_differing(use, manifest):
    """``questions/requiredcondition-differing-from-a-present-non-false-required``: a bind whose ``required`` is
    present and not ``false()`` and whose Vellum ``requiredCondition`` reads otherwise, so a Vellum save rewrites
    ``required`` to it (``parser.js::parseBindElement`` reads the condition first; ``defaultOptions.js::getBindList``
    writes ``required`` from it, ``util.js::writeHashtags`` as the XPath its hashtags stand for). The condition is
    read as Vellum reads it, its hashtags standing for the XPath ``_hashtag_path`` gives (the observation's
    ``conditions``: HQ's XPath grammar with Vellum's hashtag production), and compared with ``required`` by
    structure (``_shape``): the same structure is the same condition, however each is spelled."""
    form, bind, _ = _bind(use)
    if bind is None:
        return None if form is None else False
    # The condition Vellum reads: its ``vellum:`` spelling, else the bare one the form builder also writes
    # (``parser.js::parseVellumAttrs``), which the observation reads no hashtags of, so that one is not settled.
    condition = bind.get(f"{{{VELLUM}}}requiredCondition") or bind.get("requiredCondition")
    required = bind.get("required")
    # parser.js::parseBoolAttributeValue: Vellum reads a required that is false() (lowercased, its white space
    # removed) or empty as not required, and writes it as false() whatever the condition.
    if condition is None or required is None or "".join(required.lower().split()) in ("", "false()"):
        return False
    if form.readings is None:
        return None
    held, expected = form.readings.conditions.get(condition), form.tree(required)
    if held is None or expected is None:
        return None
    resolved = _resolve_hashtags(form, held)
    if resolved is None:
        return None
    return _shape(resolved) != _shape(expected)


def message_without_condition(use, manifest):
    """``questions/validation-message-without-a-validation-condition``: a bind with a ``jr:constraintMsg`` and no
    ``constraint``, which Vellum marks as an error (``javaRosa/plugin.js::validateConstraintMsgAttr`` for a message
    with content, the ``constraintMsgItext`` validation for one it did not name itself; ``baseSpecs.js`` for a
    literal one). A message naming a text (``_itext_id``, over its structure as HQ's XPath grammar reads it) that
    holds no content in any language passes Vellum's checks where its id is the one Vellum makes for it, which
    this does not read: not settled here."""
    form, bind, _ = _bind(use)
    if bind is None:
        return None if form is None else False
    message = bind.get(f"{{{JAVAROSA}}}constraintMsg")
    if message is None or (bind.get("constraint") or "").strip():
        return False
    parsed = form.parsed(message)
    if parsed is None:
        return None
    if "error" not in parsed and "jr:itext" in parsed["functions"]:
        tree = form.tree(message)
        if tree is None:
            return None
        text_id = _itext_id(tree)
        if text_id is not None and text_id in form.itext_ids and form.itext_blank(text_id):
            return None
    return True


def literal_validation_message(use, manifest):
    """``questions/literal-jr-constraintmsg-text-no-itext``: a ``jr:constraintMsg`` that is not a ``jr:itext()``
    call on a string, which Vellum keeps only as its hidden ``constraintMsgAttr`` (``javaRosa/plugin.js``:
    ``getITextID`` takes the id of a ``jr:itext`` call alone). Read from Core's parse of the message."""
    form, bind, _ = _bind(use)
    if bind is None:
        return None if form is None else False
    message = bind.get(f"{{{JAVAROSA}}}constraintMsg")
    if message is None:
        return False
    parsed = form.parsed(message)
    if parsed is None:
        return None
    if "error" in parsed:
        return True
    if bind in form.protected_constraint_messages:
        return False
    return not (parsed["functions"] == ["jr:itext"] and parsed["expressions"] == ["XPathStringLiteral"])


def authored_readonly(use, manifest):
    """``questions/bind-readonly``: every readonly except a protected message's exact technical carrier.

    Core's ``processStandardBindAttributes`` accepts readonly; Vellum retains it only in raw bind
    attributes (``parser.js::parseBindElement``, ``writer.js::getBindList``). Nova derives this one
    carrier, whereas an authored readonly remains outside Nova's vocabulary.
    """
    form, bind, node = _bind(use)
    if bind is None:
        return None if form is None else True
    if form.readings is None:
        if (
            node is not None
            and not isinstance(node, tuple)
            and _local(node).startswith("nova_constraint_message_")
            and bind.get("readonly") == "true()"
            and bind.get("relevant") == "false()"
            and bind.get("type") == "xsd:string"
        ):
            return None  # a possible technical carrier still needs its owning message's recorded parse
        return True
    return not any(carrier is bind for carrier, _ in form.protected_constraint_messages.values())


# Itext -------------------------------------------------------------------------------


def _itext_value(use):
    """The itext ``<value>`` a use sits on (the element, or its ``form``), with its form; (form, None) otherwise."""
    form, element = _form_element(use)
    if form is None:
        return None, None
    text = element.getparent()
    translation = text.getparent() if text is not None else None
    if translation is None or (_local(element), _local(text), _local(translation)) != ("value", "text", "translation"):
        return form, None
    return form, element


def long_itext_role(use):
    """The single known role of a long value. A missing use or a shared id with
    incompatible roles has no verdict from this source-only classifier."""
    form, value = _itext_value(use)
    if value is None or value.get("form") != "long":
        return None
    roles = form.literal_itext_roles.get(value.getparent().get("id"), ())
    return next(iter(roles)) if len(roles) == 1 else None


def _inner(element):
    """An element's content as written: its text and its children with their tails."""
    return (element.text or "") + "".join(etree.tostring(child, encoding=str) for child in element)


# The texts no runtime reads a ``markdown`` value of: a hint (``FormEntryPrompt.getHintText``) and a validation
# message, by the body's ``<alert>`` or the bind's ``jr:constraintMsg`` (``FormEntryPrompt.getConstraintText``),
# each asking for no form. Their copies are ``questions/hint-markdown-form``'s and
# ``questions/validation-message-markdown-form``'s, INERT whether they equal the text or differ from it.
UNREAD_MARKDOWN_KINDS = frozenset({"hint", "alert", "message"})


def markdown_differing(use, manifest):
    """``questions/markdown-form-differing-from-the-default-text``: a ``markdown`` value whose content differs from
    its text's default value in the same language, on a label, a choice or a help text, which a Vellum save
    replaces with it (``javaRosa/plugin.js::loadXML`` loads the markdown value as the default text, and the writer
    writes both from it). A text holding no default value has none to differ from: not settled here. A text every
    question reference names as a hint or a validation message is the INERT entries' (``UNREAD_MARKDOWN_KINDS``)."""
    form, value = _itext_value(use)
    if form is None:
        return None
    if value is None or value.get("form") != "markdown":
        return False
    plain = [other for other in _children(value.getparent()) if _local(other) == "value" and other.get("form") is None]
    if not plain:
        return None
    if _inner(plain[0]) == _inner(value):
        return False
    kinds, unplaced = form.itext_references
    held = kinds.get(value.getparent().get("id"))
    if held is not None and held <= UNREAD_MARKDOWN_KINDS:
        return False
    if held is None and unplaced:
        return None
    return True


def markdown_in_some_languages(use, manifest):
    """``questions/a-label-with-a-markdown-form-in-some-languages-only-…``: a ``markdown`` value for a text whose
    entry in another language holds no ``markdown`` value or no value of its own, where the languages show two texts:
    the default translation holds no ``markdown`` value of the text, an entry holds one beside no value of its own
    and other than the default's value, or an entry without one holds a value other than the default's ``markdown``
    value and not a blank the form builder fills from the default's text. Core lays the default language's keys under
    each language's own (``Localizer.getLocaleData``, the form's ``new Localizer(true, true)``), so a language without
    the copy shows the default's copy and its own value where a runtime reads the text without its form (Android's
    hierarchy, ``getLongText``), and a language without the value the default's value; only where these differ do
    the languages show two texts; the rest of the class is
    ``questions/a-markdown-form-in-some-languages-only-each-other-language-holding-the-default-s``, HELD.

    The translations read are the reader's (``lib/commcare/reader/xform/itext.ts``): where an app JSON carries the
    form, those of its ``langs``, a removed language's left to ``translation-for-a-language-not-in-langs``, and the
    default is the first language's where the form holds it, else the first held, as HQ's build marks it
    (``xform.py::XForm.exclude_languages``, ``set_default_language(langs[0])``); a form outside an app JSON says only
    its own translations, and its default is ``FormFile.default_translation``."""
    form, value = _itext_value(use)
    if form is None:
        return None
    if value is None or value.get("form") != "markdown":
        return False
    text_id = value.getparent().get("id")
    translations = list(form.translations)
    default_translation = form.default_translation
    if form.app_form is not None:
        app, _ = form.app_form
        langs = [lang for lang in app.doc.get("langs") or [] if isinstance(lang, str)]
        if langs:
            if value.getparent().getparent().get("lang") not in langs:
                return False
            translations = [translation for translation in translations if translation.get("lang") in langs]
            first = [translation for translation in translations if translation.get("lang") == langs[0]]
            default_translation = (first or translations or [None])[0]

    def values_of(translation):
        """The text's default and ``markdown`` values in one translation, or None where it holds no entry."""
        for entry in _children(translation) if translation is not None else ():
            if _local(entry) == "text" and entry.get("id") == text_id:
                values = [held for held in _children(entry) if _local(held) == "value"]
                plain = next((held for held in values if held.get("form") is None), None)
                copy = next((held for held in values if held.get("form") == "markdown"), None)
                return plain, copy
        return None

    def blank(element):
        return not (element.text or "").strip() and not _children(element)

    entries = [
        held for held in (values_of(other) for other in translations) if held is not None and held != (None, None)
    ]
    if all(plain is not None and copy is not None for plain, copy in entries):
        return False
    default = values_of(default_translation)
    if default is None or default[0] is None or default[1] is None:
        return True
    default_plain, default_copy = default
    for plain, copy in entries:
        if plain is None and _inner(copy) != _inner(default_plain):
            return True
        if (
            plain is not None
            and copy is None
            and _inner(plain) != _inner(default_copy)
            and not (blank(plain) and not blank(default_plain))
        ):
            return True
    return False


def blank_in_the_first_language(use, manifest):
    """``questions/an-explicitly-blank-value-in-the-first-language-where-another-holds-text``: an empty ``<value>``
    in the app's first language, Vellum's default (``views/formdesigner.py``: ``'langs': app.langs``;
    ``javaRosa/plugin.js``: ``Itext.setDefaultLanguage(langs[0])``), where another app language's value of the same
    text and form holds content, so a Vellum save fills it from that language
    (``javaRosa/itext.js::getValueOrDefault``). A blank value in any other language is the HELD entry's, read as no
    translation. Read on a form the app JSON carries, whose ``langs`` say it; a form outside an app JSON does not
    say: None."""
    form, value = _itext_value(use)
    if form is None:
        return None
    if value is None or value.text or _children(value):
        return False
    if form.app_form is None:
        return None
    app, _ = form.app_form
    langs = [lang for lang in app.doc.get("langs") or [] if isinstance(lang, str)]
    if not langs:
        return None
    text = value.getparent()
    translation = text.getparent()
    if translation.get("lang") != langs[0]:
        return False
    for other in form.translations:
        if other is translation or other.get("lang") not in langs:
            continue
        for entry in _children(other):
            if _local(entry) == "text" and entry.get("id") == text.get("id"):
                for held in _children(entry):
                    if (
                        _local(held) == "value"
                        and held.get("form") == value.get("form")
                        and (held.text or _children(held))
                    ):
                        return True
    return False


def markdown_with_formatting_off(use, manifest):
    """``questions/a-markdown-form-in-a-form-whose-text-formatting-is-off``: a ``markdown`` value of a label, a
    choice or a help text in a form whose ``vellum:ignore`` holds ``markdown`` (``parser.js``, split on spaces),
    which the form builder's next save drops: it writes the copy only where the form's ``noMarkdown`` is off
    (``javaRosa/plugin.js::contributeToModelXML``). A text every question reference names as a hint or a validation
    message is the INERT entries' (``UNREAD_MARKDOWN_KINDS``)."""
    form, value = _itext_value(use)
    if form is None:
        return None
    if value is None or value.get("form") != "markdown":
        return False
    if "markdown" not in (form.root.get(f"{{{VELLUM}}}ignore") or "").split(" "):
        return False
    kinds, unplaced = form.itext_references
    held = kinds.get(value.getparent().get("id"))
    if held is not None and held <= UNREAD_MARKDOWN_KINDS:
        return False
    if held is None and unplaced:
        return None
    return True


def _itext_text(use):
    """The itext ``<text>`` whose ``id`` a use sits on, with its form; (form, None) otherwise."""
    form, element = _form_element(use)
    if form is None:
        return None, None
    translation = element.getparent()
    if _local(element) != "text" or translation is None or _local(translation) != "translation":
        return form, None
    return form, element


def itext_read_only_in_expressions(use, manifest):
    """``questions/itext-entry-referenced-only-from-jr-itext-in-an-expression``: a text id no question references
    (``Form.question_itext``: its controls' label, hint, help, alert and repeat caption, its choices' labels and its
    binds' validation messages, each as Vellum's ``getITextID`` reads it) that an expression's ``jr:itext()`` reads,
    which Vellum drops (an itext item is written only where a question holds it,
    ``javaRosa/util.js::getItextItemsFromMugs``). The ids an expression reads are its ``jr:itext`` calls' string
    arguments, over its structure as HQ's XPath grammar reads it (``Form.itext_reads``)."""
    form, text = _itext_text(use)
    if form is None:
        return None
    if text is None:
        return False
    text_id = text.get("id")
    held, unplaced = form.question_itext
    if text_id in held:
        return False
    if unplaced:
        return None
    reads = form.itext_reads
    if reads is None:
        return None
    ids, unsure = reads
    if text_id in ids:
        return True
    return None if unsure else False


# The itext ids a runtime reads as a form's pragmas (commcare-core FormMetaIndicatorUtil.FORM_DESCRIPTOR;
# formplayer FormSession.getPragma's keys).
PRAGMA_IDS = frozenset(
    {
        "Pragma-Form-Descriptor",
        "Pragma-Skip-Full-Form-Validation",
        "Pragma-Submit-Automatically",
        "Pragma-Suppress-Autosync",
        "Pragma-Volatility-Key",
        "Pragma-Volatility-Entity-Title",
        "Pragma-Volatility-Window",
    }
)


def unreferenced_pragma(use, manifest):
    """``questions/itext-pragma-entries-…``: a text whose id is a pragma key and that no question references
    (``Form.question_itext``), which Vellum drops as unreferenced itext."""
    form, text = _itext_text(use)
    if form is None:
        return None
    if text is None or text.get("id") not in PRAGMA_IDS:
        return False
    held, unplaced = form.question_itext
    if text.get("id") in held:
        return False
    return None if unplaced else True


# Appearances (the controls' ``appearance`` attributes) -----------------------------------------


def _control_appearance(use):
    form, element = _form_element(use)
    if form is None:
        return None, None, None
    value = element.get("appearance")
    if value is None or form.body is None or element not in form.body_elements:
        return form, None, None
    return form, element, value


def appearance_whitespace_read_otherwise(use, manifest):
    """``questions/an-appearance-holding-such-whitespace-that-some-runtime-reads…``: an appearance whose whitespace
    some runtime's read of that element takes otherwise than its single-spaced form: a read the surface records
    acts on the one and not the other (``AppearanceRule``, ``element_facts``; Android's whole-string match of
    ``minimal`` with a trailing space, Web Apps' tokens split on a space)."""
    form, element, value = _control_appearance(use)
    if element is None:
        return None if form is None else False
    spaced = " ".join(value.split())
    if spaced == value:
        return False
    facts = element_facts(manifest, form, element)
    return any(
        appearance_matches(value, rule) != appearance_matches(spaced, rule)
        for rule in appearance_rules(manifest)
        if rule.reads(facts)
    )


def appearance_words(manifest, document, element, value, readers=None):
    """What the runtimes read of one element's appearance: the reads whose rule acts on it there (each item's key),
    and each of its whitespace-separated words no such read takes, in order (a word is read where a read's rule acts
    on it alone, or, for a read of the second word, where it is that word and the read acts on the value)."""
    facts = element_facts(manifest, document, element)
    rules = [
        rule for rule in appearance_rules(manifest) if (readers is None or rule.reader in readers) and rule.reads(facts)
    ]
    matched = {rule.key for rule in rules if appearance_matches(value, rule)}
    words = value.split(" ")
    unread = []
    for index, word in enumerate(value.split()):
        read = any(
            appearance_matches(word, rule)
            or (
                rule.match == 'word 1 split on " "'
                and index == 1
                and len(words) > 1
                and appearance_matches(value, rule)
            )
            for rule in rules
            if rule.key in matched
        )
        if not read:
            unread.append(word)
    return matched, unread


def appearance_token_no_runtime_reads(use, manifest):
    """``questions/any-other-multi-token-string-holding-a-token-no-runtime-reads-on``: an appearance of several words
    one of which no runtime's read of that element takes in its place (``appearance_words``), other than a label's
    appearance starting ``floating-`` (its own row), where dropping those words changes a runtime's reading. Where it
    may not, the value may be the HELD-NEW class beside it
    (``questions/a-multi-token-string-holding-tokens-no-runtime-reads-on-that``, ``minimal hint-as-placeholder foo``
    on a select), which turns on the class of what is left (``xform/appearances.ts::droppingKeepsReading``), and the
    use is not settled."""
    form, element, value = _control_appearance(use)
    if element is None:
        return None if form is None else False
    if len(value.split()) < 2:
        return False
    if _local(element) == "trigger" and value.startswith("floating-"):
        return False
    unread = appearance_words(manifest, form, element, value)[1]
    if not unread:
        return False
    if _dropping_changes_reading(manifest, form, element, value, unread):
        return True
    rest = " ".join(word for word in value.split() if word not in unread)
    return False if _rest_read_as_written(manifest, form, element, rest) else None


def unread_words_dropped(manifest, document, element, value):
    """Whether an element's appearance is in the HELD class beside ``appearance_token_no_runtime_reads``'s
    (``questions/a-multi-token-string-holding-tokens-no-runtime-reads-on-that``): several words, some no runtime's
    read takes, whose dropping leaves every runtime's reading the same. Its unread words are that class's, as Nova's
    reader drops them (``xform/appearances.ts::droppingKeepsReading``), so none is a use of its own."""
    if not isinstance(document, Form) or element not in document.body_elements or len(value.split()) < 2:
        return False
    if _local(element) == "trigger" and value.startswith("floating-"):
        return False
    unread = appearance_words(manifest, document, element, value)[1]
    if not unread or _dropping_changes_reading(manifest, document, element, value, unread):
        return False
    return _rest_read_as_written(manifest, document, element, " ".join(w for w in value.split() if w not in unread))


def _rest_read_as_written(manifest, document, element, rest):
    """Whether what is left of an appearance once its unread words are dropped is a value the runtimes read as it is
    written, no refused class taking it (``xform/appearances.ts::droppingKeepsReading``: the rest's own class is no
    refusal): every word a read takes alone by its exact token, no single word holding a value Android matches inside
    it, and no per-row token the per-row refusals take. True, or None where the rest needs a reading this check does
    not make (a case variant, an ``intent:`` id, one word holding a value Android matches inside it)."""
    facts = element_facts(manifest, document, element)
    rules = [rule for rule in appearance_rules(manifest) if rule.reads(facts)]
    words = rest.split(" ")
    if rest != rest.lower() or rest.startswith("intent:"):
        return None
    # A single word holding a value Android matches inside it is a reading of its own
    # (``android_inside_match_other``); in a string of several words Android reads only the values the rows name.
    if len(words) == 1 and any(
        rule.reader == "android" and rule.match in INSIDE_MATCHES and appearance_matches(rest, rule) for rule in rules
    ):
        return None
    control = _row_control(document, element)
    if _per_row_without_leading_digits(rest, control) or _per_row_holding_read(
        manifest, document, element, rest, control
    ):
        return None
    read = all(
        any(rule.match not in INSIDE_MATCHES and appearance_matches(word, rule) for rule in rules) for word in words
    )
    return True if read else None


# Web Apps' per-row patterns (``const.js::PER_ROW_PATTERN``, ``PER_ROW_REPEAT_PATTERN``), as ``form_ui.js`` tests
# each space-separated token of a question's or group's appearance.
PER_ROW = re.compile(r"\d+-per-row(\s|$)")
PER_ROW_REPEAT = re.compile(r"\d+-per-row-repeat(\s|$)")
# The controls whose ``receive-`` and ``broadcast-`` words Web Apps reads (``entries.js::getEntry``,
# ``buildBroadcastTopics``, ``enableReceiver``), by the control their element is.
RECEIVE_CONTROLS = frozenset({"select1", "text", "barcode"})
BROADCAST_CONTROLS = frozenset({"text", "image", "audio", "video", "document"})
UPLOAD_ROW_CONTROLS = {"image/*": "image", "audio/*": "audio", "video/*": "video", "application/*,text/*": "document"}


def _row_control(document, element):
    """The control an appearance sits on as the per-row and channel rows name it: a Vellum repeat, a group wrapping a
    repeat as a direct child (``repeat-wrapper``), another group, a text input (an input typed ``xsd:string`` or
    untyped), a barcode input, an upload by its media type, or the element's own name."""
    local = _local(element)
    if local == "group":
        return "repeat-wrapper" if any(_local(child) == "repeat" for child in _children(element)) else "group"
    if local == "input":
        bind = document.control_bind(element) if isinstance(document, Form) else None
        kind = (bind.get("type") if bind is not None else None) or ""
        kind = kind.removeprefix("xsd:")
        return {"": "text", "string": "text", "barcode": "barcode"}.get(kind, "input-other")
    if local == "upload":
        return UPLOAD_ROW_CONTROLS.get(element.get("mediatype"), "upload-other")
    return local


def _per_row_token(value, wrapper):
    """The first token Web Apps' per-row pattern matches; on a group wrapping a repeat, the first its per-row-repeat
    pattern matches whose text before its first ``-`` ends in a digit."""
    for token in value.split(" "):
        if wrapper:
            if PER_ROW_REPEAT.search(token) and re.search(r"\d$", token[: token.index("-")]):
                return token
        elif PER_ROW.search(token):
            return token
    return None


def _per_row_without_leading_digits(value, control):
    if control == "repeat":
        return False
    token = _per_row_token(value, control == "repeat-wrapper")
    if token is None:
        return False
    return re.match(r"\+?\d", token[: token.index("-")]) is None


def _android_inside(manifest, facts, value):
    return {
        rule.token
        for rule in appearance_rules(manifest)
        if rule.reader == "android"
        and rule.match in INSIDE_MATCHES
        and rule.reads(facts)
        and appearance_matches(value, rule)
    }


def _per_row_holding_read(manifest, document, element, value, control):
    if control == "repeat":
        return False
    wrapper = control == "repeat-wrapper"
    token = _per_row_token(value, wrapper)
    if token is None:
        return False
    digits = re.match(r"\+?(\d+)", token[: token.index("-")])
    if digits is None:
        return False
    held = digits.group(1) + ("-per-row-repeat" if wrapper else "-per-row")
    if token == held:
        return False
    if control in RECEIVE_CONTROLS and "receive" in token:
        return True
    if control in BROADCAST_CONTROLS and "broadcast" in token:
        return True
    facts = element_facts(manifest, document, element)
    return bool(_android_inside(manifest, facts, token) - _android_inside(manifest, facts, held))


def per_row_without_leading_digits(use, manifest):
    """``questions/a-per-row-token-the-first-token-web-apps-per-row-pattern-matches-does``: the per-row token
    (``_per_row_token``: on a question or a group, the first token ``const.js::PER_ROW_PATTERN`` matches; on a group
    wrapping a repeat, the first ``PER_ROW_REPEAT_PATTERN`` matches whose text before its first ``-`` ends in a
    digit) whose text before its first ``-`` does not start, after at most one ``+``, with a digit
    (``x2-per-row``): ``form_ui.js`` reads the row count with ``parseInt`` of that text, which is no number. A
    Vellum repeat's own appearance is no runtime's (Core moves the wrapper's label to it, never an appearance)."""
    form, element, value = _control_appearance(use)
    if element is None:
        return None if form is None else False
    return _per_row_without_leading_digits(value, _row_control(form, element))


def per_row_holding_another_read_value(use, manifest):
    """``questions/a-per-row-token-the-first-token-web-apps-per-row-pattern-matches-starts``: a per-row token with
    leading digits that itself holds another value a runtime reads there: ``receive`` on a control whose receiver
    Web Apps reads, ``broadcast`` on one whose sender it reads, or a value Android matches inside the string that
    ``<k>-per-row`` (``<k>-per-row-repeat`` on a group wrapping a repeat) does not hold, so writing the count alone
    would drop that read. A token already spelled ``<k>-per-row``, and a ``receive-``, ``broadcast-`` or Android
    word of its own beside it, stay their own rows'."""
    form, element, value = _control_appearance(use)
    if element is None:
        return None if form is None else False
    return _per_row_holding_read(manifest, form, element, value, _row_control(form, element))


def _dropping_changes_reading(manifest, document, element, value, unread):
    """Whether dropping an appearance's unread words changes a runtime's reading of it, as the reader decides it
    (``xform/appearances.ts::droppingKeepsReading``): nothing is left, a read of the whole value takes what is left,
    a dropped word holds a value Android matches inside the string, or the second word, which Web Apps reads by its
    position, moves."""
    rest = [word for word in value.split() if word not in unread]
    if not rest:
        return True
    rest_text = " ".join(rest)
    facts = element_facts(manifest, document, element)
    rules = [rule for rule in appearance_rules(manifest) if rule.reads(facts)]
    if any(rule.match == "whole" and appearance_matches(rest_text, rule) for rule in rules):
        return True
    if any(
        rule.reader == "android" and rule.match in ("contains", "index") and appearance_matches(word, rule)
        for word in unread
        for rule in rules
    ):
        return True

    def second(text):
        words = text.split(" ")
        return words[1] if len(words) > 1 else None

    return any(rule.match == 'word 1 split on " "' for rule in rules) and second(value) != second(rest_text)


def case_variant_read_differently(use, manifest):
    """``questions/a-case-variant-of-numeric-short-or-ethiopian-as-the-whole``: a whole appearance an Android read
    takes ignoring case (``WidgetFactory.buildBasicWidget``: ``equalsIgnoreCase("numeric")`` on a text input or
    secret, ``toLowerCase().equals("ethiopian")`` on a date; ``StringWidget.shouldSupportIMEAction``:
    ``equalsIgnoreCase`` of ``short``) spelled otherwise than the lowercase value, such as ``Numeric``. Web Apps
    compares each space-separated token exactly (``form_ui.js::getMatchingStyles``), so it ignores the variant
    Android reads as the value. The use's key names the read (``appearance:android/<value>``); its rule, as the
    surface records it, must compare the whole appearance of this element and act on it, and the use is in the
    class where the appearance is not the value itself. A read recorded otherwise than as a whole match is not
    placed here: None."""
    form, element, value = _control_appearance(use)
    if element is None:
        return None if form is None else False
    facts = element_facts(manifest, form, element)
    reads = [
        rule
        for rule in appearance_rules(manifest)
        if rule.key == use.key and rule.reads(facts) and appearance_matches(value, rule)
    ]
    if not reads:
        return False
    if any(rule.match != "whole" for rule in reads):
        return None
    return any(value != rule.token for rule in reads)


# Data Parent ------------------------------------------------------------------------


def _nearest_repeat(form, path):
    """The repeat (a path ``Form.repeat_paths`` holds) a node's path sits strictly under, the innermost, or None."""
    held = [repeat for repeat in form.repeat_paths if path.startswith(f"{repeat}/")]
    return max(held, key=len) if held else None


def data_parent_crossing_a_repeat(use, manifest):
    """``questions/data-parent-crossing-a-repeat``: a body control whose data node sits under another repeat than
    the control itself (Vellum: "Data parent of question in repeat group must be (in) the same repeat group",
    ``baseSpecs.js``'s ``dataParent`` validation). Read on the control's ``ref`` as an absolute path; a ``ref`` written
    otherwise is not placed here."""
    form, element = _form_element(use)
    if form is None:
        return None
    if form.body is None or element not in form.body_elements or element.get("ref") is None:
        return False
    path = element.get("ref").strip()
    if not path.startswith("/"):
        return None
    control_repeat = None
    node = element.getparent()
    while node is not None and node is not form.body:
        if _local(node) == "repeat" and node.get("nodeset"):
            control_repeat = node.get("nodeset").strip()
            break
        node = node.getparent()
    return _nearest_repeat(form, path) != control_repeat


def _placed_control(use):
    """A body control's form, element, its data path (``ref``, or a repeat's ``nodeset``) and the path of the group
    or repeat it stands in on screen as Vellum's parser takes its parent (the nearest enclosing ``group`` with a
    ``ref`` or ``repeat`` with a ``nodeset``; the data root at the body's top); ``(form, None, None, None)`` for a
    use on anything else, and None for the path where the control's is not absolute."""
    form, element = _form_element(use)
    if form is None or form.body is None or element not in form.body_elements:
        return form, None, None, None
    attribute = "nodeset" if _local(element) == "repeat" else "ref"
    if element.get(attribute) is None or form.data_root is None:
        return form, None, None, None
    path = element.get(attribute).strip()
    screen = f"/{_local(form.data_root)}"
    node = element.getparent()
    if (
        attribute == "nodeset"
        and _local(node) == "group"
        and (node.get("appearance") or "").lower() != "field-list"
        and [child for child in _children(node) if _local(child) in QUESTION_CONTROLS] == [element]
    ):
        # A repeat's wrapping group gives it a label, not a screen parent.
        # A model iteration's native nodeset is its inner item. Its authored
        # Data Parent belongs to the enclosing model-iteration data node.
        container = path.removesuffix("/item")
        if container != path and any(form.paths[repeat] == container for repeat in form.model_repeats):
            path = container
        node = node.getparent()
    while node is not None and node is not form.body:
        if _local(node) == "repeat" and node.get("nodeset"):
            screen = node.get("nodeset").strip()
            break
        if _local(node) == "group" and node.get("ref"):
            screen = node.get("ref").strip()
            break
        node = node.getparent()
    return form, element, (path if path.startswith("/") else None), screen


def data_parent_at_the_form_root(use, manifest):
    """``questions/data-parent-at-the-form-root-under-a-grouped-control``: a body control inside a group whose data
    node is a child of the data root. Vellum's parser names that data parent ``#form``
    (``parser.js::parseControlElement``), and its Data Parent check reports "Must be valid path" on every open. A
    control inside a repeat is the crossing class's."""
    form, element, path, screen = _placed_control(use)
    if element is None:
        return None if form is None else False
    if path is None:
        return None
    if data_parent_crossing_a_repeat(use, manifest):
        return False
    root = f"/{_local(form.data_root)}"
    return screen != root and path.rsplit("/", 1)[0] == root


def data_parent_on_a_group_or_repeat(use, manifest):
    """``questions/data-parent-on-a-group-or-repeat``: a group's or repeat's control whose data node stands under
    another group than the one the control stands in, at a place other than the data root. Vellum's save writes a
    group's own answers only under the group's place in its data tree, before it places the group itself
    (``form.js::dataTree``), so the group's answers are lost. The data root and a crossed repeat are their own
    classes'."""
    form, element, path, screen = _placed_control(use)
    if element is None or _local(element) not in ("group", "repeat"):
        return None if form is None else False
    if path is None:
        return None
    if data_parent_crossing_a_repeat(use, manifest):
        return False
    parent = path.rsplit("/", 1)[0]
    return parent != screen and parent != f"/{_local(form.data_root)}"


# The keys a class does not declare that the inventory's rows name, by class (``menus-and-case-lists/
# module-display-separately``, ``module-referral-label-case-label`` (HQ's agriculture template app carries both on
# every menu), ``display-style-on-an-advanced-or-shadow-module``,
# ``legacy-detail-type-key``, ``legacy-detail-custom-variables-key``, ``detail-print-template``, ``ui-bookkeeping-keys-…``;
# ``forms-and-case-writes/no-vellum-removed-field-dynamic-key``, ``put-in-root-on-a-form-dynamic-key``,
# ``update-multi-name-update-multi``); the rows' own items spell them, which a test holds the map to.
ROW_UNDECLARED_KEYS = {
    "Module": frozenset({"display_separately", "referral_label", "case_label"}),
    "AdvancedModule": frozenset({"display_style"}),
    "ShadowModule": frozenset({"display_style"}),
    "Detail": frozenset({"type", "custom_variables", "print_template"}),
    "DetailColumn": frozenset(
        {
            "hasAutocomplete",
            "calc_xpath",
            "isTab",
            "hasNodeset",
            "nodeset",
            "relevant",
            "nodesetCaseType",
            "nodesetFilter",
        }
    ),
    # The Case Detail page writes ``isTab`` on every tab it saves (``details/bootstrap5/column.js::serialize``).
    "DetailTab": frozenset({"isTab"}),
    "Form": frozenset({"no_vellum", "put_in_root"}),
    "AdvancedForm": frozenset({"no_vellum", "put_in_root"}),
    # No row names a key a basic form's actions do not declare: the catch-all refuses every one.
    "FormActions": frozenset(),
    "UpdateCaseAction": frozenset({"update_multi", "name_update_multi"}),
    "OpenCaseAction": frozenset({"update_multi", "name_update_multi"}),
}
UNDECLARED = ".<undeclared>"


def undeclared_key_no_row_names(use, manifest):
    """``menus-and-case-lists/any-other-undeclared-key``, ``forms-and-case-writes/any-other-undeclared-key``: a key an
    object's class does not declare (``schema:<Class>.<undeclared>``, which jsonobject keeps) other than the ones the
    inventory's rows name for that class (``ROW_UNDECLARED_KEYS``)."""
    at = _json(use)
    if at is None or at.key is None or not use.key.endswith(UNDECLARED):
        return None
    if _in_reference_details(at):
        return False  # ``menus-and-case-lists/module-ref-details`` holds every key of a detail HQ's build never writes
    names = ROW_UNDECLARED_KEYS.get(use.key[len("schema:") : -len(UNDECLARED)])
    return None if names is None else at.key not in names


def _in_reference_details(at):
    """Whether a use sits in a menu's ``ref_details``, which HQ's build never writes (``Module.get_details`` turns the
    ``ref_*`` details off), so the inventory's row for the key holds the whole value by where it sits."""
    module = at.nearest(*MODULES)
    pair = (module or {}).get("ref_details")
    return isinstance(pair, dict) and any(value is pair for _, value in at.scope)


# HELD-NEW classes beside an allowing class of their key ----------------------------
#
# Where an entry HELD-NEW splits one value of a key an allowing entry also names, by that value's grammar or bound,
# the line between what Nova holds and what it does not hold yet is one predicate over the value. Each reader here
# draws it as Nova's reader of HQ's apps does (the module that claims the entry, named in each docstring), from the
# use's own value and the objects or elements that hold it, never from another part of the app. A use it does not
# read (one of a suite, where the key is also a parser's) it leaves unjudged (None), and the use is then held as it
# was (``manifest_usage.standing``).


# HQ's property grammar with parents (``helpers/validators.py::validate_property``, which
# ``IndexedFormBaseValidator.check_case_properties`` runs on every written key; ``basicActions.ts::HQ_PROPERTY_PATH``),
# matched whole: Python's ``re.match`` of a pattern ending in ``$`` takes one newline before the end, which the
# optional ``\n`` spells here.
HQ_PROPERTY_PATH = re.compile(r"[a-zA-Z][\w-]*(/[a-zA-Z][\w-]*)*\n?")
# The index steps an update key may take before its property (``case_config_ui.js::caseProperty.validate``).
UPDATE_INDEX_STEPS = frozenset({"parent", "host"})


def _authored_property_name(name):
    """Whether Nova's case property grammar takes a name (``authoredCasePropertyNameSchema``)."""
    return (
        AUTHORED_CASE_PROPERTY_NAME.fullmatch(name) is not None
        and name not in NOT_CANONICAL_STANDARD_NAMES
    )


def _held(value, key):
    """``value[key]`` where ``value`` is an object, else None."""
    return value.get(key) if isinstance(value, dict) else None


def _writes_own_update(update_case):
    """Whether HQ's build writes a basic form's ``update_case`` map: the action is active (``_active``); under the
    condition ``never`` the map is the inert class Nova's reader reads it as
    (``forms-and-case-writes/update-case-update-map-under-condition-never``), which no key of it is a write of."""
    return _active(update_case)


def _written_maps(at):
    """The property maps a use of an action's keys holds, each ``(slot, map)``: ``own`` (a basic form's
    ``update_case``), ``worker`` (its ``usercase_update``), ``child`` (a child case's ``case_properties``), ``load``
    and ``open`` (an advanced load's or open action's ``case_properties``). A use of a form's ``actions`` holds every
    one of its actions' maps, a use of ``update_case`` that action's, a use of a map that map. None for any other
    use."""
    owner, cls, value = at.owner, at.scope[-1][0], at.value
    if at.key == "update" and cls == "UpdateCaseAction":
        actions = at.scope[-2][1] if len(at.scope) > 1 else None
        if _held(actions, "usercase_update") is owner:
            return [("worker", value)]
        return [("own", value if _writes_own_update(owner) else None)]
    if at.key == "case_properties" and cls == "OpenSubCaseAction":
        return [("child", value)]
    if at.key == "case_properties" and cls == "LoadUpdateAction":
        return [("load", value)]
    if at.key == "case_properties" and cls == "AdvancedOpenCaseAction":
        return [("open", value)]
    if at.key == "update_case" and cls == "FormActions":
        return [("own", _held(value, "update") if _writes_own_update(value) else None)]
    if at.key == "actions" and cls in FORMS:
        own = _held(value, "update_case")
        maps = [
            ("own", _held(own, "update") if _writes_own_update(own) else None),
            ("worker", _held(_held(value, "usercase_update"), "update")),
        ]
        for slot, name in (("child", "subcases"), ("load", "load_update_cases"), ("open", "open_cases")):
            listed = _held(value, name)
            maps += [(slot, _held(action, "case_properties")) for action in listed or () if isinstance(listed, list)]
        return maps
    return None


def _written_properties(at):
    """The slot, key and property a use's maps write (``_written_maps``), where Nova's reader reads the key as a
    write of that property: a key with an index step on a child case, the worker's record or an open action is
    refused before its property is read (``basicActions.ts``: ``illegalChildKey``, ``usercaseSlash``;
    ``advancedActions.ts``: the open action's ``slash``), as is one outside HQ's grammar with parents (a child
    case's key excepted, which is read as a location key first) or through an index step other than ``parent`` or
    ``host``. None for a use that holds no map."""
    maps = _written_maps(at)
    if maps is None:
        return None
    found = []
    for slot, held in maps:
        for key in held if isinstance(held, dict) else ():
            if not isinstance(key, str):
                continue
            if slot in ("child", "worker", "open") and "/" in key:
                continue
            if slot != "child" and HQ_PROPERTY_PATH.fullmatch(key) is None:
                continue
            *steps, written = key.split("/")
            if any(step not in UPDATE_INDEX_STEPS for step in steps):
                continue
            found.append((slot, key, written))
    return found


def _basic_update_has_unaddressable_letter(slot, key, property_name):
    if slot != "own" or key != property_name or not _non_ascii_core_name(property_name):
        return False

    def addressable(code, table):
        return any(
            low <= code <= high
            for ranges in (table["initial"], table["continuationOnly"])
            for low, high in zip(ranges[::2], ranges[1::2])
        )

    return any(
        unicodedata.category(character) == "Lo"
        and not any(addressable(ord(character), table) for table in _worker_name_ranges())
        for character in property_name
    )


def basic_update_key_with_unaddressable_letter(use, manifest):
    """The own-case update whose generated bind holds an uncased, unaddressable letter."""
    at = _json(use)
    written = _written_properties(at) if at is not None else None
    return None if written is None else any(_basic_update_has_unaddressable_letter(*entry) for entry in written)


def _basic_accented_update(at, slot, key, name, *, roman_numeral=False, cyrillic=False):
    """A stock Basic follow-up, whose selected case receives this exact root text answer on each submit."""
    if slot != "own" or key != name or not 1 <= len(name) <= 255 or name.isascii():
        return False
    if _basic_secondary_android_property(at, slot, key, name):
        return False
    permitted = r"[A-Za-z][A-Za-z0-9_Ⅰ-ⅿ-]*" if roman_numeral else r"[A-Za-z][A-Za-z0-9_À-ÖØ-öø-ÿ-]*"
    if cyrillic:
        permitted = r"[A-Za-z][A-Za-z0-9_Ѐ-ӿ-]*"
    if re.fullmatch(permitted, name) is None:
        return False
    android = _worker_name_ranges()[1]
    ranges = tuple(
        (low, high)
        for pairs in (android["initial"], android["continuationOnly"])
        for low, high in zip(pairs[::2], pairs[1::2])
    )
    if not roman_numeral and not all(any(low <= ord(character) <= high for low, high in ranges) for character in name):
        return False
    form = at.nearest("Form")
    if form is None or _requires(form) != "case":
        return False
    module = at.nearest("Module")
    if module is None or _multi_select(module):
        return False
    case_type = module.get("case_type")
    if cyrillic and (not isinstance(case_type, str) or not case_type):
        return False
    search = module.get("search_config") or {}
    if _offers_search(module) and search.get("data_registry") and search.get("data_registry_workflow") == "load_case":
        return False
    actions = _actions(form)
    update = actions.get("update_case") or {}
    if _condition(update) != "always" or _active(actions.get("close_case")):
        return False
    mappings = _held(update, "update")
    mapping = _held(mappings, key)
    if not isinstance(mapping, dict) or mapping.get("update_mode") not in ("always", "edit"):
        return False
    xform = at.own_xform
    if xform is None:
        return False
    question = _held(mapping, "question_path")
    if cyrillic and not _sole_cyrillic_editor_mapping(actions, mappings, key, question):
        return False
    path = _absolute(xform, question)
    node = xform.node(path) if path else None
    if node is None or isinstance(node, tuple) or node.getparent() is not xform.data_root:
        return False
    controls = xform.question_controls(path)
    bind = xform.bind(path)
    if cyrillic:
        input_binds = _root_question_binds(xform, node)
        if (question != xform.paths[node] or not _ordinary_editor_controls(xform)
                or len(controls) != 1 or controls[0].get("ref") != question
                or len(input_binds) > 1
                or any(row.get("nodeset") != question for row in input_binds)
                or (bind is not None and bind.get("type") not in (None, "string", "xsd:string"))
                or {"appearance", "readonly"}.intersection(controls[0].attrib)):
            return False
    bind_type = bind.get("type", "string").split(":")[-1] if bind is not None else "string"
    return len(controls) == 1 and _local(controls[0]) == "input" and bind_type == "string"


_ATTRIBUTE_WITH_SPELLING = etree.XPath("@*[name() = $qualified]")


def _ordinary_editor_path(element, attribute, root):
    lexical = _ATTRIBUTE_WITH_SPELLING(element, qualified=f"vellum:{attribute}")
    shadow = lexical[0] if lexical else element.get(f"{{{VELLUM}}}{attribute}")
    if not shadow:
        return True
    raw = element.get(attribute)
    return shadow == raw or (
        raw is not None and raw.startswith(f"/{root}/")
        and shadow == f"#form/{raw[len(root) + 2:]}"
    )


def _ordinary_editor_controls(xform):
    """The measured Vellum case uses only direct absolute control references."""
    root = _local(xform.data_root)
    if xform.body is None:
        return False
    if xform.model is not None and not all(
        _ordinary_editor_path(bind, "nodeset", root) for bind in xform.model.iterfind(f"{{{XFORMS}}}bind")
    ):
        return False
    for control in xform.body.iter():
        if not isinstance(control.tag, str) or _local(control) not in QUESTION_CONTROLS:
            continue
        ref, nodeset = control.get("ref"), control.get("nodeset")
        if "bind" in control.attrib or (ref is not None and nodeset is not None):
            return False
        if not all(_ordinary_editor_path(control, attribute, root) for attribute in ("ref", "nodeset", "bind")):
            return False
        raw = ref if ref is not None else nodeset
        if raw is None:
            continue
        if not raw.startswith(f"/{root}/") or raw.strip() != raw or "::" in raw:
            return False
        path = expression_tree(raw)
        if not path or path[0] != "path" or path[1] != "absolute" or not all(
            step[0] == "child" and step[1] != "*" and not step[2] for step in path[4]
        ):
            return False
    return True


def _root_question_binds(xform, node):
    """Binds reaching the same root question, including relative and self steps."""
    root_name = _local(xform.data_root)
    question = xform.paths[node]
    binds = []
    for path, rows in xform.binds.items():
        # Core's bind reader takes abbreviated steps and no explicit axes.
        if "::" in path:
            continue
        tree = expression_tree(path)
        if not tree or tree[0] != "path":
            continue
        if tree[1] == "absolute" and tree[4][:1] == [["child", root_name, 0]]:
            context = "/"
        elif tree[1] == "relative":
            context = f"/{root_name}"
        else:
            continue
        if all(step[0] in ("child", "self") for step in tree[4]) and _resolved(context, tree[4]) == question:
            binds.extend(rows)
    return binds


def _sole_cyrillic_editor_mapping(actions, mappings, key, question):
    """HQ passes raw question paths and conflicts to Vellum, which shows the first mapping."""
    if not isinstance(question, str) or not question.startswith("/"):
        return False

    def maps_question(mapping):
        return _held(mapping, "question_path") == question

    def has_mapping(rows):
        return isinstance(rows, list) and any(map(maps_question, rows))

    if any(other != key and maps_question(mapping) for other, mapping in mappings.items()):
        return False
    opened = actions.get("open_case")
    if maps_question(_held(opened, "name_update")) or has_mapping(_held(opened, "conflicts")):
        return False
    conflicts = _held(actions.get("update_case"), "conflicts")
    return not isinstance(conflicts, dict) or not any(map(has_mapping, conflicts.values()))


def basic_accented_editor_mapping(use, manifest):
    """The traced Basic mapping is admitted by Android but marked as an error by Vellum."""
    at = _json(use)
    written = _written_properties(at) if at is not None else None
    return None if written is None else any(_basic_accented_update(at, *entry) for entry in written)


def basic_roman_numeral_update_editor_refusal(use, manifest):
    """Vellum's plain Case Property editor marks a saved Unicode Roman numeral."""
    at = _json(use)
    written = _written_properties(at) if at is not None else None
    return None if written is None else any(
        _basic_accented_update(at, *entry, roman_numeral=True) for entry in written
    )


def basic_cyrillic_editor_mapping(use, manifest):
    """A Cyrillic letter leaves the pinned Vellum Case Property editor's alphabet."""
    at = _json(use)
    written = _written_properties(at) if at is not None else None
    return None if written is None else any(
        _basic_accented_update(at, *entry, cyrillic=True) for entry in written
    )


def _basic_secondary_android_property(at, slot, key, property_name):
    if slot != "own" or not _android_unicode_property(property_name):
        return False
    form = at.nearest("Form")
    if form is None:
        return False
    actions = _actions(form)
    action = actions.get("update_case") or {}
    mappings = action.get("update") or {}
    conflicts = action.get("conflicts") or {}
    question = _held(mappings.get(key), "question_path")
    if not isinstance(question, str) or not question:
        return False

    def paths(rows):
        return [path for row in rows if isinstance(path := _held(row, "question_path"), str) and path]

    opening = actions.get("open_case") or {}
    assigned = {"name": paths([opening.get("name_update"), *(opening.get("conflicts") or [])])}
    if not assigned["name"]:
        del assigned["name"]
    for name, mapping in mappings.items():
        found = paths([mapping, *(conflicts.get(name) or [])])
        if found:
            assigned[name] = found
    for name in conflicts.keys() - mappings.keys():
        found = paths(conflicts[name])
        if found:
            assigned[name] = found
    primary = next((name for name, questions in assigned.items() if question in questions), None)
    return (
        primary is not None and primary != key
        and (primary in mappings or (primary == "name" and _requires(form) == "none" and _active(opening)))
        and all(AUTHORED_CASE_PROPERTY_NAME.fullmatch(part) is not None for part in primary.split("/"))
    )


def basic_secondary_android_unicode_key(use, manifest):
    """Vellum checks the first Basic mapping to the question. Android reads a later Unicode name."""
    at = _json(use)
    written = _written_properties(at) if at is not None else None
    return None if written is None else any(_basic_secondary_android_property(at, *entry) for entry in written)

def basic_android_unicode_key(use, manifest):
    """An Android-readable update kept by Case Management, including a primary mapping."""
    at = _json(use)
    written = _written_properties(at) if at is not None else None
    return None if written is None else any(
        slot == "own"
        and _android_unicode_property(name)
        and not _basic_secondary_android_property(at, slot, key, name)
        and not _basic_accented_update(at, slot, key, name)
        and not _basic_accented_update(at, slot, key, name, cyrillic=True)
        for slot, key, name in written
    )


def _advanced_android_unicode_property(slot, key, property_name):
    return slot in ("load", "open") and _android_unicode_property(property_name)


def advanced_android_unicode_key(use, manifest):
    """The advanced editor and Android can keep this exact generated property key."""
    at = _json(use)
    written = _written_properties(at) if at is not None else None
    return None if written is None else any(_advanced_android_unicode_property(*entry) for entry in written)


def basic_child_android_unicode_key(use, manifest):
    """The Basic child-case map keeps an Android-readable key."""
    at = _json(use)
    written = _written_properties(at) if at is not None else None
    return None if written is None else any(
        slot == "child" and _android_unicode_property(name) for slot, _, name in written
    )


def basic_worker_android_unicode_key(use, manifest):
    """Basic worker case writes keep their exact Android-readable key."""
    at = _json(use)
    written = _written_properties(at) if at is not None else None
    return None if written is None else any(
        slot == "worker" and _android_unicode_property(name) for slot, _, name in written
    )


def _in_worker_name_table(name, table):
    """Whether every unit of ``name`` is in one pinned worker's name table (``portableName.ts::isPortableName``
    past the first unit, which an HQ property name keeps ASCII)."""
    return all(
        any(low <= ord(char) <= high
            for intervals in (table["initial"], table["continuationOnly"])
            for low, high in zip(intervals[::2], intervals[1::2]))
        for char in name
    )


def _unreadable_preloaded_names(at):
    """The non-ASCII property names a form's preloads read that Formplayer's lexer, whose table holds Android's
    API 23 one, does not read (``preloads.ts::preloadNameRefusal``): a Basic ``case_preload`` of a form that
    requires a case and an Advanced load's ``preload``, each a property HQ's validator admits, whose last step
    (less the one trailing newline HQ's grammar takes) HQ's build reads by name in the preload's XPath
    (``xform.py::XForm.add_case_preloads``). Empty for a use other than a form's ``actions``."""
    if at.key != "actions" or at.scope[-1][0] not in FORMS or not isinstance(at.value, dict):
        return []
    form = at.owner
    maps = []
    if form.get("doc_type") != "AdvancedForm" and _requires(form) == "case":
        maps.append(_held(at.value.get("case_preload"), "preload"))
    for load in at.value.get("load_update_cases") or ():
        maps.append(_held(load, "preload"))
    web, _ = _worker_name_ranges()
    found = []
    for preload in maps:
        for value in (preload or {}).values() if isinstance(preload, dict) else ():
            if not isinstance(value, str) or HQ_PROPERTY_PATH.fullmatch(value) is None:
                continue
            name = value.removesuffix("\n").split("/")[-1]
            if name in HQ_CASE_RESERVED_WORDS or name.isascii():
                continue
            if not _in_worker_name_table(name, web):
                found.append(name)
    return found


def non_ascii_core_name_key(use, manifest):
    """A non-ASCII XML name no worker can use where it stands: a written key Android's API 23 lexer cannot read
    (Web Apps saves no non-ASCII case element), outside the two witnessed Basic own-case refusals, or a preloaded
    name neither lexer reads."""
    at = _json(use)
    written = _written_properties(at) if at is not None else None
    if written is None:
        return None
    _, android = _worker_name_ranges()
    return bool(_unreadable_preloaded_names(at)) or any(
        _non_ascii_core_name(property_name)
        and not _in_worker_name_table(property_name, android)
        and not _basic_update_has_unaddressable_letter(slot, key, property_name)
        and not _basic_accented_update(at, slot, key, property_name, roman_numeral=True)
        for slot, key, property_name in written
    )


# The keys a prompt reaches CommCare HQ under as a request setting of its own (``case_search/models.py``:
# ``CONFIG_KEYS_MAPPING``, the tag key, the owner exclusion key and the query key;
# ``lib/commcare/reader/search/prompts.ts::RESERVED_REQUEST_KEYS``), whose prompt is another class's.
PROMPT_REQUEST_KEYS = frozenset(
    {
        "case_type",
        "x_commcare_data_registry",
        "x_commcare_custom_related_case_property",
        "x_commcare_include_all_related_cases",
        "commcare_sort",
        "x_commcare_endpoint_id",
        "x_commcare_tag_module_name",
        "commcare_blacklisted_owner_ids",
        "_xpath_query",
    }
)
# A Search field's name (``lib/domain/modules.ts::SEARCH_INPUT_NAME_PATTERN``).
_SEARCH_KEY_EDGE_SPACE = " \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"


def _search_label_key(name):
    return (
        bool(name) and name[-1] not in _SEARCH_KEY_EDGE_SPACE
        and not re.search(r"(?<!\\)#", name)
        and not any(char in "=\ufffe\uffff" or (ord(char) < 32 and char != "\t") or unicodedata.category(char) == "Cs" for char in name)
    )


def _search_group_membership_key(name):
    return bool(name) and not any(char in "\ufffe\uffff" or (ord(char) < 32 and char != "\t") or unicodedata.category(char) == "Cs" for char in name)


def _search_input_name(name):
    return "'" not in name and _search_label_key(name)
# The case attributes a prompt can be named for, and the case's name, which HQ's search matches by its own rule: a
# prompt without ``exclude`` named for one is another class's (``prompts.ts::ATTRIBUTE_PROMPT_NAMES``).
ATTRIBUTE_PROMPT_NAMES = frozenset({"case_id", "owner_id", "status", "name"})


def _prompt_slot(use, key):
    """The prompt a use of its ``key`` sits on, or None."""
    at = _json(use)
    if at is None or at.key != key or at.scope[-1][0] != "CaseSearchProperty":
        return None
    return at.owner


def _parent_path_prompt_key(use, depth, widget=None, *, or_more=False):
    """A native Search key follows each saved index identifier to its terminal property."""
    prompt = _prompt_slot(use, "name")
    if prompt is None:
        return None
    key = prompt.get("name")
    if not isinstance(key, str):
        return False
    *links, prop = key.split("/")
    if len(links) < depth or (not or_more and len(links) != depth):
        return False
    if not all(_index_is_xml_name(link) and all(_worker_name_acceptance(link)) for link in links):
        return False
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*", prop) or not _authored_property_name(prop):
        return False
    if prop in {"case_id", "case_name", "date_opened", "last_modified", "owner_id", "external_id",
                "status", "name", "case_type", "closed_on", "location_id", "commcare_search_score"}:
        return False
    config = _json(use).nearest("CaseSearch") or {}
    return (not config.get("case_search_endpoint_id") and not prompt.get("exclude")
            and not prompt.get("is_group") and (prompt.get("input_") or None) == widget)


@cache
def _reads_related_request_path(name):
    """Match the top-level ancestor comparison and Step HQ dispatches in CSQL."""
    from eulxml.xpath import parse
    from eulxml.xpath.ast import BinaryExpression, Step

    if not _search_input_name(name) or "/" not in name:
        return False
    try:
        comparison = parse(f'{name} = "proof"')
    except (TypeError, RuntimeError) as rejected:
        if isinstance(rejected, RuntimeError):
            parse("thisisdumb")  # reset the parser after a syntax error, as HQ does
        return False
    return (isinstance(comparison, BinaryExpression)
            and comparison.op == "="
            and isinstance(comparison.left, BinaryExpression)
            and comparison.left.op == "/"
            and isinstance(comparison.left.right, Step))


def related_date_range_prompt_key(use, manifest):
    prompt = _prompt_slot(use, "name")
    if prompt is None:
        return None
    name = prompt.get("name")
    config = _json(use).nearest("CaseSearch") or {}
    return (isinstance(name, str) and not prompt.get("exclude")
            and not prompt.get("is_group") and prompt.get("input_") == "daterange"
            and not config.get("case_search_endpoint_id") and _search_input_name(name) and "/" in name
            and (_reads_related_request_path(name) or not prompt.get("allow_blank_value")))


def direct_parent_text_prompt_key(use, manifest):
    return _parent_path_prompt_key(use, 1)


def direct_parent_date_prompt_key(use, manifest):
    return _parent_path_prompt_key(use, 1, "date")


def two_parent_links_date_prompt_key(use, manifest):
    return _parent_path_prompt_key(use, 2, "date")


def three_parent_links_date_prompt_key(use, manifest):
    return _parent_path_prompt_key(use, 3, "date")


def four_parent_links_date_prompt_key(use, manifest):
    return _parent_path_prompt_key(use, 4, "date")


def five_parent_links_date_prompt_key(use, manifest):
    return _parent_path_prompt_key(use, 5, "date", or_more=True)


def two_parent_links_text_prompt_key(use, manifest):
    return _parent_path_prompt_key(use, 2)


def three_parent_links_text_prompt_key(use, manifest):
    return _parent_path_prompt_key(use, 3, or_more=True)


def prompt_key_outside_nova_s_name_grammar(use, manifest):
    """A key HQ's build writes as a translation key Core's locale reader cannot find, or that stops the build: on the
    app JSON's field name, and on a suite ``prompt``'s ``key``, under which Nova's own archive writes the label's
    ``search_property.m<n>.<key>`` string Core reads the same way."""
    at = _xml(use, "runtime")
    if at is not None and _local(at.element) == "prompt":
        name = at.element.get("key")
    else:
        prompt = _prompt_slot(use, "name")
        if prompt is None:
            return None
        # A heading's name keys its wording, which Android never draws: the heading classes read it, as
        # ``prompts.ts`` does.
        if prompt.get("is_group") is True:
            return False
        name = prompt.get("name")
    if not isinstance(name, str):
        return None
    if "'" in name or name in PROMPT_REQUEST_KEYS:
        return False
    return not _search_input_name(name)


def _unread_related_prompt_key(use, manifest):
    """An active key holding ``/`` that HQ does not read as one related property, the key or False; None off a name."""
    prompt = _prompt_slot(use, "name")
    if prompt is None:
        return None
    name = prompt.get("name")
    if not isinstance(name, str):
        return None
    if "'" in name or name in PROMPT_REQUEST_KEYS or not _search_input_name(name) or "/" not in name:
        return False
    config = _json(use).nearest("CaseSearch") or {}
    if prompt.get("exclude") is True or name in ATTRIBUTE_PROMPT_NAMES or config.get("case_search_endpoint_id"):
        return False
    if related_date_range_prompt_key(use, manifest) or _reads_related_request_path(name):
        return False
    return name


@cache
def _key_joins_conditions(name):
    """HQ compiles ``<key> = "<answer>"`` (``CaseSearchQueryBuilder._get_query``): an ``and`` or ``or`` in the key
    is the top of that query, which the answer completes only in its last condition."""
    from eulxml.xpath import parse
    from eulxml.xpath.ast import BinaryExpression

    try:
        query = parse(f'{name} = "proof"')
    except (TypeError, RuntimeError) as rejected:
        if isinstance(rejected, RuntimeError):
            parse("thisisdumb")  # reset the parser after a syntax error, as HQ does
        return False
    return isinstance(query, BinaryExpression) and query.op in ("and", "or")


@cache
def _key_counts_related_records(name):
    """HQ compiles ``<key> = "<answer>"`` (``CaseSearchQueryBuilder._get_query``): where the key is one
    ``subcase-count`` call, that call is the comparison's left side, which ``filter_dsl.py::build_filter_from_ast``
    compiles as a count of related records (``_is_subcase_count``) before any property comparison, the answer the
    count (``subcase_functions.py::_extract_subcase_query_parts``: ``int(case_count)``)."""
    from eulxml.xpath import parse
    from eulxml.xpath.ast import BinaryExpression, FunctionCall

    try:
        query = parse(f'{name} = "proof"')
    except (TypeError, RuntimeError) as rejected:
        if isinstance(rejected, RuntimeError):
            parse("thisisdumb")  # reset the parser after a syntax error, as HQ does
        return False
    return (isinstance(query, BinaryExpression) and query.op == "=" and isinstance(query.left, FunctionCall)
            and query.left.name == "subcase-count")


def related_prompt_key_hq_s_search_cannot_read(use, manifest):
    """HQ raises compiling ``<key> = "<answer>"`` for any answer (``filter_dsl.py::build_filter_from_xpath``)."""
    key = _unread_related_prompt_key(use, manifest)
    return key if key is None else (
        bool(key) and not _key_joins_conditions(key) and not _key_counts_related_records(key)
    )


def related_prompt_key_hq_reads_as_several_conditions(use, manifest):
    key = _unread_related_prompt_key(use, manifest)
    return key if key is None else bool(key) and _key_joins_conditions(key)


def related_prompt_key_hq_reads_as_a_count_of_related_records(use, manifest):
    key = _unread_related_prompt_key(use, manifest)
    return key if key is None else bool(key) and _key_counts_related_records(key)


def prompt_key_containing_an_apostrophe(use, manifest):
    prompt = _prompt_slot(use, "name")
    if prompt is None:
        return None
    name = prompt.get("name")
    return (prompt.get("is_group") is not True and isinstance(name, str) and "'" in name)


def auto_select_on_a_single_basic_list(use, manifest):
    """The Detail editor only keeps automatic selection when its short case list selects several cases."""
    at = _json(use)
    if at is not None and at.key == "auto_select" and at.scope[-1][0] == "Detail":
        module, pair = at.nearest(*MODULES), at.nearest("DetailPair")
        return (module is not None and module.get("doc_type") in (None, "Module") and bool(module.get("case_type"))
                and pair is not None and module.get("case_details") is pair and pair.get("short") is at.owner
                and at.value is True and at.owner.get("multi_select") is not True)
    # A runtime datum alone cannot identify the Basic list: HQ also emits an
    # automatic single datum for Advanced loads from a lookup fixture.
    return None


def _basic_multi_select_maximum(use):
    """The source maximum on a basic menu's short list that actually selects several cases."""

    at = _json(use)
    if at is None or at.key != "max_select_value" or at.scope[-1][0] != "Detail":
        return None
    detail, pair, module = at.owner, at.nearest("DetailPair"), at.nearest(*MODULES)
    if pair is None or pair.get("short") is not detail or module is None:
        return False
    if module.get("doc_type") not in (None, "Module") or not module.get("case_type"):
        return False
    if detail.get("multi_select") is not True:
        return False
    return _max_select_number(detail.get("max_select_value"))


def _flat_close_has_only_its_selected_case_block(xform):
    """Recognize a close on each selected row, including its actual case-id bind."""
    if (xform.body is None or len(xform.model_repeats) != 1 or len(xform.save_to_case) != 1
            or any(_local(node) not in ("body", "group", "repeat") for node in xform.body_elements)):
        return False
    wrapper, = xform.model_repeats
    block, = xform.save_to_case
    path = xform.paths.get(wrapper)
    block_path = xform.paths.get(block)
    if (path != f"/{_local(xform.data_root)}/nova_selected_cases"
            or block_path != f"{path}/item/nova_operations/nova_close_selected_cases"):
        return False
    controls = [node for node in xform.body_elements if _local(node) == "repeat"]
    if (len(controls) != 1 or controls[0].get("nodeset") != f"{path}/item"
            or controls[0].get(f"{{{JAVAROSA}}}count") != f"{path}/@count"
            or ("selected_cases", "jr://instance/selected-entities/selected_cases") not in xform.declared_instances):
        return False
    case = block.find(f"{{{CASE}}}case")
    if case is None or _children(block) != [case] or [node.tag for node in _children(case)] != [f"{{{CASE}}}close"]:
        return False
    reference = xform.bind(f"{block_path}/case/@case_id")
    if reference is None or reference.get("calculate") != "current()/../../../../@id":
        return False
    # A condition on any emitted container would make this a different workflow.
    return not any(bind.get("relevant") for nodes in xform.binds.values() for bind in nodes)


def _bounded_answer_condition(expression, nodeset, plain_answers, *, allow_always):
    if nodeset not in plain_answers:
        return False
    if allow_always and expression == "true()":
        return True
    def local_condition(node):
        if not node:
            return False
        if not allow_always and node[:2] in (["binary", "and"], ["binary", "or"]):
            return local_condition(node[2]) and local_condition(node[3])
        if node[:2] != ["binary", "="]:
            return False
        _, _, left, right = node
        return (
            left[:2] == ["path", "absolute"]
            and left[2] in plain_answers - {nodeset}
            and left == expression_tree(left[2])
            and right[:1] == ["text"]
        )

    return local_condition(expression_tree(expression))


def _bounded_flat_form(use, *, followup):
    """One ordinary unconditional own-case close supplies a manually or automatically chosen 101-case datum."""
    value = _basic_multi_select_maximum(use)
    if value is None:
        return None
    if not 101 <= value <= (2_147_483_647 if followup else 101):
        return False
    at = _json(use)
    stored = at.nearest("Application", "LinkedApplication")
    if stored is None:
        return None
    modules = stored.get("modules") or []
    if (len(modules) != 1 or stored.get("cloudcare_enabled") is not True
            or stored.get("case_sharing") or stored.get("auto_gps_capture") is True):
        return False
    module = modules[0]
    forms = _forms(module)
    detail = at.owner
    search = module.get("search_config") or {}
    if (len(forms) != 1 or (module.get("parent_select") or {}).get("active") or module.get("root_module_id")
            or module.get("module_filter") or module.get("session_endpoint_id")
            or module.get("case_list_session_endpoint_id") or detail.get("filter") or detail.get("lookup_enabled")
            or detail.get("case_tile_template") or detail.get("persist_case_context")
            or (module.get("case_list") or {}).get("show")
            or (module.get("case_list_form") or {}).get("form_id")
            or search.get("properties") or search.get("auto_launch") or search.get("inline_search")):
        return False
    form = forms[0]
    actions = _actions(form)
    if (_requires(form) != "case" or (form.get("doc_type") or "Form") != "Form"
            or form.get("form_filter") or form.get("session_endpoint_id")
            or form.get("post_form_workflow") not in (None, "", "default")
            or _active(actions.get("open_case"))
            or any(_active(actions.get(name)) and actions[name].get("update")
                   for name in ("update_case", "usercase_update"))
            or any((actions.get(name) or {}).get("preload") for name in ("case_preload", "usercase_preload", "load_from_form"))
            or any(_active(child) for child in _subcases(form))):
        return False
    app = at.app
    xform = app.xform(form) if app is not None else None
    if xform is None:
        return None
    plain_answers = set()
    always_visible = set()
    if followup:
        if xform.body is None or xform.model_repeats or xform.save_to_case:
            return False
        controls = [element for element in _children(xform.body) if hasattr(element, "tag")]
        for control in controls:
            ref = control.get("ref")
            if (_local(control) != "input" or not isinstance(ref, str)
                    or not re.fullmatch(r"/[A-Za-z_][A-Za-z0-9_.-]*/[A-Za-z_][A-Za-z0-9_.-]*", ref)):
                return False
            bind = xform.bind(ref)
            if (bind is None or bind.get("type") not in ("xsd:string", "string")
                    or any(bind.get(name) for name in ("calculate", "constraint"))):
                return False
            plain_answers.add(ref)
            if not bind.get("relevant"):
                always_visible.add(ref)
        generated = None
    else:
        if not _flat_close_has_only_its_selected_case_block(xform):
            return False
        generated = xform.paths[xform.model_repeats[0]]
    for nodeset, binds in xform.binds.items():
        if generated is not None and nodeset.startswith(f"{generated}/"):
            continue
        for bind in binds:
            if bind.get("constraint"):
                return False
            relevant = bind.get("relevant")
            if relevant and (
                nodeset not in plain_answers
                or not _bounded_answer_condition(relevant, nodeset, always_visible | {nodeset}, allow_always=False)
            ):
                return False
            required = bind.get("required")
            if required and not _bounded_answer_condition(required, nodeset, plain_answers, allow_always=True):
                return False
            calculate = bind.get("calculate")
            if calculate and _literal(app, calculate) is not True:
                tokens = xpath_tokens(calculate) or ()
                if len(tokens) != 1 or tokens[0].kind not in ("STR", "NUM"):
                    return False
    return True



def bounded_flat_close_maximum(use, manifest):
    return _bounded_flat_form(use, followup=False)


def bounded_flat_followup_maximum(use, manifest):
    return _bounded_flat_form(use, followup=True)

def large_maximum_on_android_only_app(use, manifest):
    """The several-case datum stalls Android independently of its parsed signed-integer limit."""
    value = _basic_multi_select_maximum(use)
    if value is None:
        return None
    app = _json(use).nearest("Application", "LinkedApplication") or {}
    return 101 < value <= 2_147_483_647 and app.get("cloudcare_enabled") is False


def multi_select_maximum_exceeds_java_int(use, manifest):
    """A signed Java integer overflow on an active source list or its emitted instance datum."""
    at = _xml(use)
    if at is not None and at.document.kind == "runtime":
        try:
            value = int(at.element.get("max-select-value"))
        except (TypeError, ValueError):
            return None
    else:
        value = _basic_multi_select_maximum(use)
    return value if value is None else value > 2_147_483_647


# The characters Core trims from the end of a line it reads of an app strings file: every one up to U+0020.
CORE_LINE_END_TRIMMED = "".join(chr(code) for code in range(0x21))


# Case-operation links and tile grouping use the same portable connection name.
CASE_OPERATION_LINK_IDENTIFIER = re.compile(r"[a-zA-Z_][a-zA-Z0-9_-]*")


def _worker_name_acceptance(name):
    def contains(character, ranges):
        code = ord(character)
        return any(low <= code <= high for low, high in zip(ranges[::2], ranges[1::2]))

    return tuple(
        bool(name)
        and contains(name[0], table["initial"])
        and all(
            contains(character, table["initial"]) or contains(character, table["continuationOnly"])
            for character in name[1:]
        )
        for table in _worker_name_ranges()
    )


def _index_identifier(index):
    """An advanced open action's index's identifier as HQ's build names it: its ``reference_id``, ``parent`` where
    that is blank."""
    reference = index.get("reference_id")
    return reference if isinstance(reference, str) and reference != "" else "parent"


def _extended_open_index_to_first_choice(at, form, loads, opens, action, index):
    """The retained open names the first manually chosen record by an exact Advanced-only child index."""
    if at.key != "reference_id" or index is None or not loads or _is_load(action, loads):
        return False
    identifier = _index_identifier(index)
    return (
        CASE_OPERATION_LINK_IDENTIFIER.fullmatch(identifier) is None
        and _index_is_xml_name(identifier)
        and all(_worker_name_acceptance(identifier))
        and index.get("relationship", "child") == "child"
        and index.get("tag") == loads[0].get("case_tag")
        and not _auto_selected(loads[0])
        and not _from_fixture(loads[0])
    )


extended_open_index_to_first_choice = _advanced_reader(_extended_open_index_to_first_choice)


def _open_indexes_for_name(use):
    at = _json(use)
    if at is None:
        return None
    if at.key == "case_indices" and at.scope[-1][0] == "AdvancedOpenCaseAction":
        return [index for index in at.value if isinstance(index, dict)] if isinstance(at.value, list) else []
    if at.scope[-1][0] == "CaseIndex":
        return [at.owner] if len(at.scope) > 1 and at.scope[-2][0] == "AdvancedOpenCaseAction" else []
    return None


def _index_is_xml_name(name):
    try:
        etree.Element(f"{{{CASE}}}{name}")
    except ValueError:
        return False
    return True


def _writer_unavailable_source(at, index, *, repeat=False, verify_repeat_source=True):
    """HQ writes this connection in the initial primary instance. Repeat templates can be absent."""
    form = at.nearest("AdvancedForm")
    action = at.nearest("AdvancedOpenCaseAction")
    if action is None or form is None:
        return False
    context = action.get("repeat_context")
    if repeat:
        update = action.get("name_update")
        path = update.get("question_path") if isinstance(update, dict) else None
        if (not isinstance(context, str) or not context or not isinstance(path, str)
                or not path.startswith(context + "/")):
            return False
        if verify_repeat_source:
            xform = at.app.xform(form) if at.app is not None else None
            if xform is None or context != _innermost_repeat(xform, path):
                return False
        _, opens = _advanced_lists(form)
        scoped = [one for one in opens if one.get("repeat_context") == context]
        if len(scoped) > 1 and sum(bool(one.get("case_indices")) for one in scoped) < 2:
            return False
    elif context not in (None, ""):
        return False
    condition = action.get("open_condition")
    accepted_conditions = ("always", "if")
    if not isinstance(condition, dict) or condition.get("type") not in accepted_conditions:
        return False
    name = _index_identifier(index)
    if name.isascii() or not _index_is_xml_name(name) or _worker_name_acceptance(name) != (True, False):
        return False
    loads, opens = _advanced_lists(form)
    tag = index.get("tag")
    if not isinstance(tag, str) or not tag:
        return False
    relationship = index.get("relationship", "child")
    if relationship == "question":
        question = index.get("relationship_question")
        xform = at.app.xform(form) if at.app is not None else None
        if not isinstance(question, str) or not question or xform is None or not _usercase_question(xform, question):
            return False
    elif relationship not in ("child", "extension"):
        return False
    if any(load.get("case_tag") == tag for load in loads):
        return True
    for earlier in opens:
        if earlier == action:
            break
        if earlier.get("case_tag") == tag:
            return earlier.get("repeat_context") in (None, "", context)
    return False


def root_open_index_writer_unavailable(use, manifest):
    """No offered worker can write this exact root Advanced index under the pinned readers."""
    indices = _open_indexes_for_name(use)
    return None if indices is None else any(_writer_unavailable_source(use.at, index) for index in indices)


def repeat_open_index_writer_unavailable(use, manifest):
    """A newly added row materializes a name Formplayer cannot serialize and Core cannot address."""
    indices = _open_indexes_for_name(use)
    return None if indices is None else any(
        _writer_unavailable_source(use.at, index, repeat=True) for index in indices
    )


def index_identifier_outside_an_xml_name(use, manifest):
    """A one-worker spelling whose owning Advanced open is outside the proven writer shape."""
    indices = _open_indexes_for_name(use)
    return None if indices is None else any(
        _index_is_xml_name(name) and sum(_worker_name_acceptance(name)) == 1
        and not _writer_unavailable_source(use.at, index)
        and not _writer_unavailable_source(use.at, index, repeat=True, verify_repeat_source=False)
        for index in indices if (name := _index_identifier(index))
    )


def index_identifier_unaddressable_in_worker_xpath(use, manifest):
    """HQ builds and restores this element, and neither worker can parse a step addressed to it."""
    indices = _open_indexes_for_name(use)
    return None if indices is None else any(
        _index_is_xml_name(name) and not any(_worker_name_acceptance(name))
        for index in indices if (name := _index_identifier(index))
    )


def _custom_short_tile_group(use, templates=("custom",)):
    at = _json(use)
    if at is None:
        return None, None
    if at.key == "case_tile_group" and at.scope[-1][0] == "Detail":
        group = at.value
    elif at.scope[-1][0] == "CaseTileGroupConfig":
        group = at.owner
    else:
        return None, None
    detail, pair, module = at.nearest("Detail"), at.nearest("DetailPair"), at.nearest(*MODULES)
    if detail is None or pair is None or pair.get("short") is not detail or module is None:
        return at, None
    if not module.get("case_type") or detail.get("case_tile_template") not in templates or not isinstance(group, dict):
        return at, None
    return at, (group, detail)


def _tile_group_connection_name(identifier):
    return _index_is_xml_name(identifier) and _worker_name_acceptance(identifier)[0]


def _tile_group_connection_attribute(identifier):
    steps = _tile_connection_path(identifier)
    return bool(steps and len(steps) == 2 and steps[0][2] != "*" and not steps[0][3]
                and steps[1] in (("step", "attribute", "case_type", ()), ("step", "attribute", "relationship", ())))


def _tile_group_plain_connection(identifier):
    steps = _tile_connection_path(identifier)
    return bool(steps and len(steps) == 1 and steps[0][2] != "*" and not steps[0][3])


def _tile_group_connection_with_interior_space(identifier):
    parts = identifier.split(" ")
    return len(parts) == 2 and all(_tile_group_connection_name(part) for part in parts)


def tile_group_by_connection_attribute(use, manifest):
    """The active short tile's group reads an attribute recorded on a case index."""
    at, tile = _custom_short_tile_group(use, ("custom", "icon_text_grid"))
    if at is None:
        return None
    if tile is None:
        return False
    group, detail = tile
    identifier = group.get("index_identifier")
    return (isinstance(identifier, str)
            and _tile_group_connection_attribute(identifier)
            and (detail.get("case_tile_template") != "custom" or not _tile_header_covers_all_cells(group, detail)))


def _tile_selector_field(node):
    return node in (
        ("path", None, None, (("step", "self", "node()", ()),)),
        ("path", None, None, (("step", "attribute", "case_type", ()),)),
        ("path", None, None, (("step", "attribute", "relationship", ()),)),
    )


def _tile_text_operand(node):
    if _tile_selector_field(node) or _tile_case_leaf(node) or node[0] == "str":
        return True
    if node[0] != "call":
        return False
    if node[1] == "string" and len(node[2]) == 1:
        return _tile_text_operand(node[2][0])
    return node[1] == "concat" and all(_tile_text_operand(part) for part in node[2])


_TILE_PARENT = ("step", "parent", "node()", ())
_TILE_INDEX = ("step", "child", "index", ())
_TILE_ORIGINAL_CONTEXT = ("path", "SLASH", ("call", "current", ()))


def _tile_named_step(step, *axes):
    kind, axis, name, tests = step
    return kind == "step" and axis in axes and not tests and name != "*" and _tile_group_connection_name(name)


def _tile_connection_leaf_step(step):
    kind, axis, name, tests = step
    return (kind == "step" and axis == "child" and (name == "*" or _tile_group_connection_name(name))
            and _tile_predicates_supported(tests))


def _tile_case_leaf(node):
    if not isinstance(node, tuple):
        return False
    if node[:3] == _TILE_ORIGINAL_CONTEXT and node[3][:1] == (_TILE_INDEX,):
        steps = node[3][1:]
    elif node[:3] == ("path", None, None):
        match node[3]:
            case (parent, case, name) if parent == case == _TILE_PARENT:
                return _tile_named_step(name, "child", "attribute") and name not in (
                    _TILE_INDEX, ("step", "child", "attachment", ()),
                )
            case (parent, case, index, *steps) if parent == case == _TILE_PARENT and index == _TILE_INDEX:
                pass
            case (parent, *steps) if parent == _TILE_PARENT:
                pass
            case _:
                return False
    else:
        return False
    match steps:
        case [name]:
            return _tile_connection_leaf_step(name)
        case [name, attribute]:
            return _tile_connection_leaf_step(name) and _tile_named_step(attribute, "attribute")
    return False


def _tile_case_leaf_use(node):
    return _tile_case_leaf(node) or (isinstance(node, tuple) and any(_tile_case_leaf_use(part) for part in node))


def _tile_group_tests_the_current_case(identifier):
    step = _tile_connection_step(identifier)
    return bool(step and any(_tile_case_leaf_use(test) for test in step[1])
                and _tile_predicates_supported(step[1]))


def tile_group_reads_the_current_case(use, manifest):
    _, tile = _custom_short_tile_group(use, ("custom", "icon_text_grid"))
    if tile is None:
        return False
    group, detail = tile
    identifier = group.get("index_identifier")
    return (isinstance(identifier, str) and _tile_group_tests_the_current_case(identifier)
            and (detail.get("case_tile_template") != "custom" or not _tile_header_covers_all_cells(group, detail)))


def _tile_stops_on_constant(node, expected):
    if node[0] == "str":
        return bool(node[1]) is expected
    if node[0] == "num":
        return (abs(node[1]) > 1e-12) is expected
    if node[0] == "neg" and node[1][0] == "num":
        return _tile_stops_on_constant(node[1], expected)
    if node == ("call", "position", ()):
        return expected
    if node[:2] == ("call", "not") and len(node[2]) == 1:
        return _tile_stops_on_constant(node[2][0], not expected)
    if node[:2] == ("call", "boolean") and len(node[2]) == 1:
        return _tile_stops_on_constant(node[2][0], expected)
    if node[0] in ("AND", "OR"):
        deciding_value = node[0] == "OR"
        for part in node[1]:
            if _tile_stops_on_constant(part, deciding_value):
                return expected == deciding_value
            if not _tile_stops_on_constant(part, not deciding_value):
                return False
        return expected != deciding_value
    return node == ("call", "true" if expected else "false", ())


def _tile_boolean_operand(node):
    return _tile_selector_test(node) or _tile_text_operand(node) or _tile_position(node)


def _tile_choice_supported(parts):
    if len(parts) == 1:
        return _tile_selector_test(parts[0])
    condition, if_true, *rest = parts
    if not _tile_boolean_operand(condition):
        return False
    return (
        (_tile_stops_on_constant(condition, False) or _tile_selector_test(if_true))
        and (_tile_stops_on_constant(condition, True) or _tile_choice_supported(rest))
    )


def _tile_selector_test(node):
    if node[0] in ("EQ", "NEQ", "LT", "LTE", "GT", "GTE") and all(_tile_position(side) for side in node[1:]):
        return True
    if node[0] in ("EQ", "NEQ"):
        return all(_tile_text_operand(side) for side in node[1:])
    if node[0] in ("AND", "OR"):
        for part in node[1]:
            if not _tile_boolean_operand(part):
                return False
            if _tile_stops_on_constant(part, node[0] == "OR"):
                return True
        return True
    if node[0] == "call":
        if node[1] in ("starts-with", "ends-with", "contains") and len(node[2]) == 2:
            return all(_tile_text_operand(part) for part in node[2])
        if node[1] in ("boolean", "not") and len(node[2]) == 1:
            return _tile_boolean_operand(node[2][0])
        if (node[1] == "if" and len(node[2]) == 3
                or node[1] == "cond" and len(node[2]) >= 3 and len(node[2]) % 2 == 1):
            return _tile_choice_supported(node[2])
        return node[1] in ("true", "false") and not node[2]
    return False


def _tile_connection_path(identifier):
    from proof.checks.xpath_tree import tree

    # The common syntax tree ports the Android lexer. Web Apps accepts some
    # other XML names, so parse the surrounding axes and predicates with an
    # ASCII first step, then restore the independently checked connection name.
    visible = identifier.lstrip(" \t\n\r")
    prefix_end = re.match(r"(?:(?:\.|self\s*::\s*node\s*\(\s*\))\s*/\s*)*(?:child\s*::\s*)?", visible).end()
    first = re.split(r"[\[ /\t\n\r]", visible[prefix_end:], maxsplit=1)[0]
    replacement = first and not first.isascii() and _tile_group_connection_name(first)
    parsed = tree(visible[:prefix_end] + "_nova_connection" + visible[prefix_end + len(first):]
                  if replacement else identifier)
    if parsed is None or parsed[:3] != ("path", None, None):
        return None
    steps = [step for step in parsed[3] if step != ("step", "self", "node()", ())]
    if not steps:
        return None
    if replacement:
        kind, axis, _name, tests = steps[0]
        steps[0] = kind, axis, first, tests
    kind, axis, name, _tests = steps[0]
    if kind == "step" and axis == "child" and (name == "*" or _tile_group_connection_name(name)):
        return steps


def _tile_project_key_test(node, key):
    if node[:3] == _TILE_ORIGINAL_CONTEXT:
        return node
    if node == ("path", None, None, (("step", "self", "node()", ()),)):
        return "path", None, None, (("step", "attribute", key, ()),)
    if node[:3] == ("path", None, None) and node[3][0] == _TILE_PARENT:
        steps = node[3][1:] or (("step", "self", "node()", ()),)
        return "path", None, None, steps
    if node[:2] == ("call", "position") and not node[2]:
        return "num", 1
    if node[0] in ("str", "num"):
        return node
    if node[0] in ("AND", "OR", "call"):
        parts = tuple(_tile_project_key_test(part, key) for part in node[-1])
        if all(part is not None for part in parts):
            return (*node[:-1], parts)
    if node[0] in ("EQ", "NEQ", "LT", "LTE", "GT", "GTE", "neg"):
        parts = tuple(_tile_project_key_test(part, key) for part in node[1:])
        if all(part is not None for part in parts):
            return node[0], *parts


def _tile_connection_step(identifier):
    steps = _tile_connection_path(identifier)
    if not steps or len(steps) > 2:
        return None
    _, _, name, tests = steps[0]
    if len(steps) == 1:
        return name, tests
    kind, axis, key, filters = steps[1]
    if (kind, axis) != ("step", "attribute") or key not in {"case_type", "relationship"}:
        return None
    result = list(tests)
    for node in filters:
        mapped = _tile_project_key_test(node, key)
        if mapped is None:
            if any(_tile_eliminates_connections(test) for test in result):
                continue
            return None
        if mapped[0] == "num":
            mapped = "call", "true" if 1 <= mapped[1] < 2 else "false", ()
        if mapped[0] == "neg" and mapped[1][0] == "num":
            mapped = "call", "false", ()
        result.append(mapped)
    return name, tuple(result)


def _tile_missing_attribute(identifier):
    steps = _tile_connection_path(identifier)
    if not steps or len(steps) != 2:
        return None
    kind, axis, name, _filters = steps[1]
    if ((kind, axis) != ("step", "attribute") or name in {"case_type", "relationship"}
            or not _tile_group_connection_name(name)):
        return None
    _, _, connection, tests = steps[0]
    if not _tile_predicates_supported(tests):
        return None
    return connection, name


def tile_group_by_missing_connection_attribute(use, manifest):
    at, tile = _custom_short_tile_group(use, ("custom", "icon_text_grid"))
    if at is None:
        return None
    if tile is None:
        return False
    group, _ = tile
    identifier = group.get("index_identifier")
    missing = _tile_missing_attribute(identifier) if isinstance(identifier, str) else None
    return bool(missing and all(name == "*" or _worker_name_acceptance(name) == (True, True) for name in missing))


def _tile_filtered_connection(identifier):
    step = _tile_connection_step(identifier)
    return bool(step and step[0] != "*" and step[1] and not _tile_ordered_predicates(step[1])
                and _tile_predicates_supported(step[1], positions=False))


def _tile_position(node):
    return (node[0] == "num" or node[0] == "neg" and node[1][0] == "num"
            or node[:2] == ("call", "count") and len(node[2]) == 1 and _tile_case_leaf(node[2][0])
            or node[0] == "call" and node[1] == "position" and not node[2])


def _tile_wildcard_or_position(identifier):
    step = _tile_connection_step(identifier)
    return bool(step and (step[0] == "*" or _tile_ordered_predicates(step[1]))
                and _tile_predicates_supported(step[1]))


def _tile_ordered_predicates(tests):
    def uses_position(node):
        if node[0] in ("EQ", "NEQ", "LT", "LTE", "GT", "GTE"):
            return all(_tile_position(side) for side in node[1:])
        if node[0] in ("AND", "OR"):
            return any(uses_position(part) for part in node[1])
        if node[:2] in (("call", "not"), ("call", "boolean"), ("call", "if"), ("call", "cond")):
            return any(uses_position(part) for part in node[2])
        return False

    return any(_tile_position(test) or uses_position(test) for test in tests)


def _tile_predicates_supported(tests, positions=True):
    if not all(_tile_call_counts_valid(node) for node in tests):
        return False
    for node in tests:
        if not ((positions and _tile_position(node)) or _tile_selector_test(node) or _tile_case_leaf(node)):
            return False
        if _tile_eliminates_connections(node):
            return True
    return True


def _tile_call_counts_valid(node):
    # These constructors validate arguments while building the XPath, even
    # for a branch the runtime will never evaluate.
    exact = {"true": 0, "false": 0, "last": 0, "boolean": 1, "not": 1, "string": 1,
             "starts-with": 2, "ends-with": 2, "contains": 2, "if": 3}
    if node[0] == "call":
        name, args = node[1:]
        if ((name in exact and len(args) != exact[name])
                or name == "cond" and (len(args) < 3 or len(args) % 2 != 1)
                or name == "position" and len(args) > 1):
            return False
        return all(_tile_call_counts_valid(arg) for arg in args)
    if node[0] in ("AND", "OR"):
        return all(_tile_call_counts_valid(part) for part in node[1])
    if node[0] in ("EQ", "NEQ", "LT", "LTE", "GT", "GTE", "ADD", "SUB", "MUL", "DIV", "MOD", "neg"):
        return all(_tile_call_counts_valid(part) for part in node[1:])
    return True


def _tile_eliminates_connections(node):
    return (_tile_stops_on_constant(node, False) or node[0] == "num" and node[1] < 1
            or node[0] == "neg" and node[1][0] == "num")


def tile_group_by_wildcard_or_position(use, manifest):
    at, tile = _custom_short_tile_group(use, ("custom", "icon_text_grid"))
    if at is None:
        return None
    if tile is None:
        return False
    group, detail = tile
    identifier = group.get("index_identifier")
    return (isinstance(identifier, str) and _tile_wildcard_or_position(identifier)
            and not _tile_group_tests_the_current_case(identifier)
            and (detail.get("case_tile_template") != "custom" or not _tile_header_covers_all_cells(group, detail)))


def tile_group_by_filtered_connection(use, manifest):
    at, tile = _custom_short_tile_group(use, ("custom", "icon_text_grid"))
    if at is None:
        return None
    if tile is None:
        return False
    group, detail = tile
    identifier = group.get("index_identifier")
    return (isinstance(identifier, str) and _tile_filtered_connection(identifier)
            and not _tile_group_tests_the_current_case(identifier)
            and (detail.get("case_tile_template") != "custom" or not _tile_header_covers_all_cells(group, detail)))


def tile_group_web_apps_connection_name(use, manifest):
    at, tile = _custom_short_tile_group(use, ("custom", "icon_text_grid"))
    if at is None:
        return None
    if tile is None:
        return False
    group, _ = tile
    identifier = group.get("index_identifier")
    if not isinstance(identifier, str):
        return False
    missing = _tile_missing_attribute(identifier)
    if missing:
        return any(name != "*" and _worker_name_acceptance(name) == (True, False) for name in missing)
    step = _tile_connection_step(identifier)
    return bool(step and step[0] != "*" and _worker_name_acceptance(step[0]) == (True, False)
                and _tile_predicates_supported(step[1]))


def _tile_group_index_starts_with_hyphen(identifier):
    return (identifier.startswith("-")
            and _tile_group_connection_name(identifier[1:]))


def tile_group_index_starts_with_hyphen(use, manifest):
    """The active group emits an index step Core cannot parse."""
    at, tile = _custom_short_tile_group(use)
    if at is None:
        return None
    if tile is None:
        return False
    identifier = tile[0].get("index_identifier")
    return isinstance(identifier, str) and _tile_group_index_starts_with_hyphen(identifier)


def tile_group_index_has_interior_space(use, manifest):
    """Core refuses two consecutive names where a single step must end."""
    at, tile = _custom_short_tile_group(use)
    if at is None:
        return None
    if tile is None:
        return False
    identifier = tile[0].get("index_identifier")
    return isinstance(identifier, str) and _tile_group_connection_with_interior_space(identifier)


def _tile_group_index_has_two_steps(identifier):
    steps = identifier.split("/")
    return (len(steps) == 2 and _tile_group_connection_name(steps[0])
            and (steps[1] == "*" or _tile_group_connection_name(steps[1])))


def tile_group_path_has_parent_step(use, manifest):
    """HQ adds a child step before the selector, so Core cannot follow its parent step."""
    from proof.checks.xpath_tree import tree

    at, tile = _custom_short_tile_group(use, ("custom", "icon_text_grid"))
    if at is None:
        return None
    if tile is None:
        return False
    identifier = tile[0].get("index_identifier")
    parsed = tree(f"./index/{identifier}") if isinstance(identifier, str) else None
    return bool(parsed and parsed[:3] == ("path", None, None)
                and any(step[:3] == _TILE_PARENT[:3] for step in parsed[3]))


def tile_group_index_traverses_scalar(use, manifest):
    """The following name is read on a leaf in Core's case index tree."""
    at, tile = _custom_short_tile_group(use)
    if at is None:
        return None
    if tile is None:
        return False
    identifier = tile[0].get("index_identifier")
    return isinstance(identifier, str) and _tile_group_index_has_two_steps(identifier)


def _tile_index_uses_last_position(identifier):
    def calls_last(node):
        if node[0] == "call":
            name, parts = node[1:]
            if name == "last" and not parts:
                return True
            if name in ("if", "cond") and len(parts) >= 3 and len(parts) % 2 == 1:
                for when, then in zip(parts[:-1:2], parts[1:-1:2], strict=True):
                    if calls_last(when):
                        return True
                    if _tile_stops_on_constant(when, False):
                        continue
                    if calls_last(then):
                        return True
                    if _tile_stops_on_constant(when, True):
                        return False
                return calls_last(parts[-1])
            return any(calls_last(part) for part in parts)
        if node[0] == "neg":
            return calls_last(node[1])
        if node[0] in ("AND", "OR"):
            for part in node[1]:
                if calls_last(part):
                    return True
                if _tile_stops_on_constant(part, node[0] == "OR"):
                    return False
        if node[0] in ("EQ", "NEQ", "LT", "LTE", "GT", "GTE", "ADD", "SUB", "MUL", "DIV", "MOD"):
            return any(calls_last(operand) for operand in node[1:])
        return False

    step = _tile_connection_step(identifier)
    if not step or not all(_tile_call_counts_valid(test) for test in step[1]):
        return False
    for test in step[1]:
        if calls_last(test):
            return True
        if _tile_eliminates_connections(test):
            return False
    return False


def tile_group_uses_last_position(use, manifest):
    at, tile = _custom_short_tile_group(use, ("custom", "icon_text_grid"))
    if at is None:
        return None
    if tile is None:
        return False
    identifier = tile[0].get("index_identifier")
    return isinstance(identifier, str) and _tile_index_uses_last_position(identifier)


def _unbalanced_tile_group_xpath(identifier):
    endings = []
    quote = None
    for character in f"string(./index/{identifier})":
        if quote is not None:
            if character == quote:
                quote = None
        elif character in ("'", '"'):
            quote = character
        elif character in ("(", "["):
            endings.append(")" if character == "(" else "]")
        elif character in (")", "]") and (not endings or endings.pop() != character):
            return True
    return quote is not None or bool(endings)


def tile_group_identifier_unbalanced(use, manifest):
    at, tile = _custom_short_tile_group(use, ("custom", "icon_text_grid"))
    if at is None:
        return None
    if tile is None:
        return False
    identifier = tile[0].get("index_identifier")
    return isinstance(identifier, str) and _unbalanced_tile_group_xpath(identifier)


def tile_group_identifier_outside_supported_connections(use, manifest):
    """Residual unsupported names. An empty name disables grouping."""
    at, tile = _custom_short_tile_group(use)
    if at is None:
        return None
    if tile is None:
        return False
    identifier = tile[0].get("index_identifier")
    return (isinstance(identifier, str) and identifier != ""
            and not _unbalanced_tile_group_xpath(identifier)
            and not _tile_group_plain_connection(identifier)
            and not _tile_group_connection_attribute(identifier)
            and not _tile_group_tests_the_current_case(identifier)
            and not _tile_missing_attribute(identifier)
            and not _tile_filtered_connection(identifier)
            and not _tile_wildcard_or_position(identifier)
            and not _tile_group_connection_with_interior_space(identifier)
            and not _tile_group_index_has_two_steps(identifier)
            and not _tile_group_index_starts_with_hyphen(identifier)
            and not _tile_index_uses_last_position(identifier))


def tile_group_header_covers_all_cells(use, manifest):
    """Web Apps draws the cells above the header boundary once, from the first member."""
    at, tile = _custom_short_tile_group(use)
    if at is None:
        return None
    if tile is None or at.key != "case_tile_group":
        return False
    group, detail = tile
    name = group.get("index_identifier")
    return (isinstance(name, str)
            and (_tile_group_connection_name(name)
                 or _tile_group_connection_attribute(name)
                 or _tile_filtered_connection(name) or _tile_wildcard_or_position(name))
            and _tile_header_covers_all_cells(group, detail))


def tile_group_header_rows_outside_core_integer(use, manifest):
    at, tile = _custom_short_tile_group(use, ("custom", "icon_text_grid"))
    if at is None:
        return None
    return bool(tile is not None and at.key == "header_rows"
                and (type(at.value) is not int or not -2_147_483_648 <= at.value <= 2_147_483_647))


def _tile_header_covers_all_cells(group, detail):
    header_rows = group.get("header_rows")
    if header_rows is None:
        header_rows = 2
    if type(header_rows) is not int:
        return False
    boxes = [
        box for column in _columns(detail)
        if _format(column) != "filter" and (box := _tile_box(column)) is not None
        and _grid_fit(box, _offered_rows(detail, "short")) == "fits"
    ]
    return bool(boxes) and header_rows >= max(y + height for _, y, _, height in boxes)


def column_hash_property(use, manifest):
    """``menus-and-case-lists/column-reading-an-unknown-hash-property``: a property column's ``field`` (HQ's
    ``PROPERTY_NAME``, with no prefix and not the worker's ``user/``) whose last word starts with ``#`` and is not
    ``#owner_name``. HQ's page takes it (``details/utils.js::isValidPropertyName``); its build rewrites
    ``#owner_name`` alone (``PropertyXpathGenerator.xpath``) and writes any other word into the step, which Core's
    lexer refuses (``Lexer.matchNCName``), so the column breaks on both workers. A name past 255 characters is a
    read (``column-reading-a-property-name-over-255-characters``), and a calculated column's field is an
    expression."""
    at = _json(use)
    if at is None or at.key != "field" or at.scope[-1][0] != "DetailColumn":
        return None
    field = at.value
    if at.owner.get("useXpathExpression") or not isinstance(field, str):
        return False
    if ":" in field or field.startswith("user/") or PROPERTY_NAME.fullmatch(field) is None:
        return False
    last = field.split("/")[-1]
    return last.startswith("#") and last != "#owner_name"


def invalid_profile_languages(use, manifest):
    """A selected profile needs a first language and an ordered subset of the app's own codes."""
    at = _json(use)
    if at is None:
        return None
    app_languages = at.app.doc.get("langs") or []
    def invalid(profile):
        languages = profile.get("langs") or []
        return not languages or any(code not in app_languages for code in languages) or len(set(languages)) != len(languages)
    profile = at.nearest("BuildProfile")
    if profile is not None:
        return invalid(profile)
    if at.key == "build_profiles" and isinstance(at.value, dict):
        return any(invalid(profile) for profile in at.value.values())
    return None


def unaddressable_answer_root(use, manifest):
    form, root = _form_element(use)
    if form is None:
        return None
    if root is not form.data_root:
        return False
    name = _local(root)
    def letter(ch):
        return ord(ch) <= 0xffff and (ch.isupper() or ch.islower() or ch == "_")
    return bool(root.prefix or not letter(name[0]) or
                any(not (letter(ch) or ord(ch) <= 0xffff and ch.isdecimal() or ch in ".-") for ch in name[1:]))


def designer_reserved_answer_root(use, manifest):
    form, root = _form_element(use)
    if form is None:
        return None
    return root is form.data_root and not root.prefix and _local(root) in {"instance", "bind", "parsererror"}


# The registry ---------------------------------------------------------------------


# Each value class the check reads, by the id of the entry that names it: a reader of a use (and the
# manifest), giving whether the use falls in that class (True), not (False), or None where the export does not
# say. The entry is REFUSED, or HELD-NEW beside an allowing class of its key (the last group). A REFUSED entry
# refused only because HQ's build refuses its state needs none (the bar reports it,
# ``proof.checks.manifest_usage.Entry.refused_by_hq_build``).
# The REFUSED classes whose uses are two symptoms the check names apart: each class's part reader by its entry's
# id (``manifest_usage.unclassified`` writes a use's part after its class). Nova's scaffolding nodes are one
# defect's (13) and the ids a person authors another's (15), so each holds its own register entry.
VARIANTS = {
    "questions/question-id-failing-the-grammar-or-meta-in-any-case": nova_scaffolding_part,
    "questions/hidden-value-with-children": nova_scaffolding_part,
}


# Menus listing another menu's forms, and the first menu's shared case ------------------------------------------


def _shadow_of(use):
    """The ShadowModule a use sits in, with its location, or (at, None) for a use in another module."""
    at, module = _module_of_detail(use)
    if module is None or module.get("doc_type") != "ShadowModule":
        return at, None
    return at, module


def unavailable_source_form(use, manifest):
    """``menus-and-case-lists/shared-form-menu-with-an-unavailable-source-form``: a version-2 ShadowModule whose
    ``source_module_id`` names no module or another ShadowModule (the menu settings page offers neither,
    ``views/modules.py::_get_shadow_module_view_context``), or whose ``excluded_form_ids`` or
    ``form_session_endpoints`` name a form its source does not hold, a form twice in its endpoints. HQ's source
    download can mint a form's id anew while those two lists keep the id the application resource holds, so on an
    app made in CommCare HQ an id that names no source form is undecided here (None): Nova's reader resolves it
    through the aligned resource (``reader/menus/sharedForms.ts::realForms``)."""
    at, shadow = _shadow_of(use)
    if at is None:
        return None
    if shadow is None:
        return False
    source = at.app.modules_by_id.get(shadow.get("source_module_id"))
    if source is None or source.get("doc_type") == "ShadowModule":
        return True
    forms = {form.get("unique_id") for form in _forms(source)}
    excluded = shadow.get("excluded_form_ids") or []
    endpoints = shadow.get("form_session_endpoints") or []
    if not isinstance(excluded, list) or not isinstance(endpoints, list):
        return True
    named = [form_id for form_id in excluded]
    seen = set()
    for row in endpoints:
        if not isinstance(row, dict) or not isinstance(row.get("form_id"), str):
            return True
        if row["form_id"] in seen:
            return True
        seen.add(row["form_id"])
        named.append(row["form_id"])
    if all(isinstance(form_id, str) and form_id in forms for form_id in named):
        return False
    return None if at.app.authored else True


def incomplete_shared_submenus(use, manifest):
    """A shortcut without one child shortcut for each owning child of its source.

    HQ reconciles these children in ``handle_shadow_child_modules``. Moving the
    source itself can leave the shortcut under its original parent.
    """
    at, shadow = _shadow_of(use)
    if at is None:
        return None
    if shadow is None:
        return False
    source = at.app.modules_by_id.get(shadow.get("source_module_id"))
    if source is None or source.get("doc_type") == "ShadowModule":
        return False  # the unavailable source's own class
    children = [module for module in at.app.modules if module.get("root_module_id") == source.get("unique_id")]
    listed = [module for module in at.app.modules if module.get("root_module_id") == shadow.get("unique_id")]
    for child in children:
        if child.get("doc_type") == "ShadowModule":
            continue
        mirrors = [
            menu
            for menu in listed
            if menu.get("doc_type") == "ShadowModule" and menu.get("source_module_id") == child.get("unique_id")
        ]
        if len(mirrors) != 1:
            return True
    return False


def _creation_datum_ids(module, form):
    """The ids of the new-case datums HQ's build gives a form, each once
    (``suite_xml/sections/entries.py::EntriesHelper.get_new_case_id_datums_meta``): a basic form's open action
    ``case_id_new_<menu type>_0`` and each subcase outside a repeat ``case_id_new_<type>_<index>``, its index
    counting the open action (``Form.session_var_for_action``); an advanced form's open actions outside a repeat
    ``case_id_new_<type>_<tag>`` (``AdvancedOpenCaseAction.case_session_var``). None for a shadow form, whose
    actions are its source's."""
    if form.get("doc_type") == "ShadowForm":
        return None
    actions = _actions(form)
    if form.get("doc_type") == "AdvancedForm":
        _, opens = _advanced_lists(form)
        return [
            f"case_id_new_{action.get('case_type')}_{action.get('case_tag')}"
            for action in opens
            if not action.get("repeat_context")
        ]
    found = []
    opens = _active(actions.get("open_case"))
    if opens:
        found.append(f"case_id_new_{module.get('case_type')}_0")
    for index, subcase in enumerate(_subcases(form)):
        if _active(subcase) and not subcase.get("repeat_context"):
            found.append(f"case_id_new_{subcase.get('case_type')}_{index + (1 if opens else 0)}")
    return found


def function_datum_without_one_creation(use, manifest):
    """``forms-and-case-writes/function-datum-endpoints-with-an-unavailable-supplier``: a form's
    ``function_datum_endpoints`` naming an id no new-case datum of the form has (``_creation_datum_ids``). HQ's build
    adds only the names it finds on the navigation frame (``post_process/endpoints.py``, ``child.id in
    form.function_datum_endpoints``), so a name given twice is one argument; Nova holds each name as the case
    creation that supplies it, twice where it is given twice, and its deep link exposes that creation once
    (``entryPointProjection.ts::exposedEntryCaseCreations``). A shadow form's are undecided here (None)."""
    at = _json(use)
    if at is None:
        return None
    form = at.nearest(*FORMS)
    if form is None:
        return None
    names = form.get("function_datum_endpoints") or []
    if not names:
        return False
    module = at.app.module_of(form)
    created = None if module is None else _creation_datum_ids(module, form)
    if created is None:
        return None
    return any(name not in created for name in names)


def _first_menu_modules(app):
    """The menus whose forms list on the app's first menu: a top-level ``put_in_root`` menu, and a
    ``put_in_root`` child of one (``menus.py::MenuContributor``)."""
    found = []
    for module in app.modules:
        if not module.get("put_in_root"):
            continue
        root = app.root(module)
        if root is None and not module.get("root_module_id"):
            found.append(module)
        elif root is not None and root.get("put_in_root") and not root.get("root_module_id"):
            found.append(module)
    return found


def _first_menu_case(app):
    """The case type every form on the first menu opens a chosen case of, as ``case_id`` with one record, or
    None where they share none; ``...`` where the export alone does not say (an advanced or shadow menu, or a
    parent selection, whose datums HQ names otherwise)."""
    menus = _first_menu_modules(app)
    forms = [(module, form) for module in menus for form in _forms(module)]
    if not forms:
        return None
    if any(module.get("doc_type") != "Module" or (module.get("parent_select") or {}).get("active") for module in menus):
        return ...
    if any(_requires(form) != "case" for _, form in forms):
        return None
    if any(_multi_select(module) for module, _ in forms):
        return None
    # HQ compares the common prefix by datum id. Basic single-case menus
    # all name it case_id. The first menu supplies the physical selector.
    return forms[0][0].get("case_type")


def _destination_reads_another_case(app, module, form, shared, *, case_list=False):
    """The destination's own case_id. Android can reuse this ID on a later command after Back.
    Formplayer reconstructs that later command with a fresh selection."""
    source = app.modules_by_id.get(module.get("source_module_id")) if module.get("doc_type") == "ShadowModule" else module
    if source is None or source.get("doc_type") == "AdvancedModule" or (source.get("parent_select") or {}).get("active"):
        return None
    forms = [form] if form is not None else _forms(source)
    reads = case_list or (bool(forms) and all(_requires(each) == "case" for each in forms))
    return reads and _multi_select(module)


def _under_the_first_menu(app, module):
    """Whether a menu's frame opens through the first menu: it lists there, or sits under a menu that does."""
    menus = _first_menu_modules(app)
    if any(module is menu for menu in menus):
        return True
    root = app.root(module)
    return root is not None and any(root is menu for menu in menus)


def link_carries_first_menu_case(use):
    at = _json(use)
    if at is None or at.key != "form_links" or not at.owner.get(at.key):
        return False
    shared = _first_menu_case(at.app)
    if shared is None or shared is ...:
        return False
    for link in at.owner[at.key]:
        target = at.app.forms_by_id.get(link.get("form_id"))
        menu = at.app.module_of(target) if target else at.app.modules_by_id.get(link.get("module_unique_id"))
        if menu is not None and _under_the_first_menu(at.app, menu) and _destination_reads_another_case(
                at.app, menu, target, shared) is False:
            return True
    return False


def _first_menu_registration_return(use):
    """For a case list's registration form on a menu under a first-menu menu whose forms open one chosen case:
    whether its return frame carries the first menu's ``case_id`` ahead of the host's command in a way Nova does
    not hold (``workflow.py::CaseListFormWorkflow``, which writes a frame for every ``post_form_workflow``), and
    whether the registration's own session holds anything for that case. ``(False, None)`` where the return
    carries nothing Nova does not hold, ``(None, None)`` where the export alone does not say."""
    at, module = _module_of_detail(use)
    if module is None:
        return None, None
    listed = module.get("case_list_form") or {}
    if not listed.get("form_id"):
        return False, None
    root = at.app.root(module)
    if root is None or not any(root is menu for menu in _first_menu_modules(at.app)):
        return False, None
    shared = _first_menu_case(at.app)
    if shared is None:
        return False, None
    if shared is ...:
        return None, None
    if module.get("case_type") == shared and not _multi_select(module):
        return False, None
    return True, _registration_holds_first_menu_case(at.app, listed.get("form_id"), shared)


def _registration_holds_first_menu_case(app, form_id, shared):
    """Whether a registration form's session holds a case HQ's return matches to the first menu's ``case_id``,
    by that ID or by its type (``workflow.py::_find_best_match`` over ``get_form_datums``): a basic follow-up's
    own ``case_id``, or a case the registration itself creates of the first menu's type, whose new-case datum
    carries that type (``entries.py::EntriesHelper.get_new_case_id_datums_meta``: the active ``open_case`` under
    its menu's type, and every subcase outside a repeat under its own, whatever its condition). Beyond those, a
    registration under another menu holds none: its parent passes on only the datums no one chooses
    (``entries.py::EntriesHelper.add_parent_datums``), and the return matches none of those. ``None`` where the
    export alone does not say: an advanced or shadow menu, a parent selection, or a follow-up under another menu,
    whose datums HQ renames against its parent's."""
    form = app.forms_by_id.get(form_id)
    reg_module = app.module_of(form) if form is not None else None
    if reg_module is None:
        return None
    if reg_module.get("doc_type") != "Module" or (reg_module.get("parent_select") or {}).get("active"):
        return None
    if _requires(form) != "case":
        opened = _actions(form).get("open_case")
        creates = [reg_module.get("case_type")] if isinstance(opened, dict) and _active(opened) else []
        creates += [each.get("case_type") for each in _subcases(form) if not each.get("repeat_context")]
        # A parent menu passes on only the datums no one chooses, and the return matches no such one.
        return shared in creates
    return None if reg_module.get("root_module_id") else True


def first_menu_registration_return_otherwise(use, manifest):
    """``menus-and-case-lists/first-menu-registration-return-without-a-compatible-case``: a case list's
    registration form on a menu of another type than the first menu's, whose session holds nothing for the first
    menu's case: HQ writes that case into the return as a read of a session value the registration lacks, and
    CommCare stops with an error once the form is sent (``_first_menu_registration_return``)."""
    carries, holds = _first_menu_registration_return(use)
    if carries is None:
        return None
    if not carries:
        return False
    at, module = _module_of_detail(use)
    if module.get("case_type") == _first_menu_case(at.app):
        return False
    return None if holds is None else not holds



# Menu and form badges, and the navigation conditions beside them -------------------------------------------------


def _first_badge(use):
    """The CustomIcon a use sits in, where it is the first of a menu's or a form's ``custom_icons``, the one HQ's
    build reads (``models/mixins.py::NavMenuItemMediaMixin.custom_icon``, read by ``suite_xml/sections/menus.py``
    and ``entries.py``), with the app; ``(at, None)`` for a later icon, one a case list or its registration
    action holds (which no build reads), or a use in no icon."""
    at = _json(use)
    if at is None:
        return None, None
    classes = [cls for cls, _ in at.scope]
    if "CustomIcon" not in classes:
        return at, None
    index = len(classes) - 1 - classes[::-1].index("CustomIcon")
    icon = at.scope[index][1]
    holder_cls, holder = at.scope[index - 1] if index > 0 else (None, None)
    if holder_cls not in (*MODULES, *FORMS) or not isinstance(holder, dict):
        return at, None
    icons = holder.get("custom_icons")
    if not isinstance(icons, list) or not icons or icons[0] is not icon:
        return at, None
    return at, icon


def badge_form_other_than_badge(use, manifest):
    """``menus-and-case-lists/custom-icon-form-other-than-badge``: a menu's or a form's first custom icon whose
    ``form`` names a display form other than ``badge``. HQ's editor saves only badges
    (``views/utils.py::handle_custom_icon_edits`` keeps ``CustomIcon.form``, which is always ``badge``)."""
    at, icon = _first_badge(use)
    if at is None:
        return None
    if icon is None:
        return False
    return icon.get("form", "badge") != "badge"


def badge_without_text(use, manifest):
    """``menus-and-case-lists/badge-missing-localized-text``: a menu's or a form's first badge with no calculation
    (``not custom_icon.xpath``, ``menus.py``, ``entries.py``), whose text holds nothing in every language of the
    app once a missing language takes the default language's (``mixins.py::custom_icon_form_and_text_by_language``):
    HQ's build names the badge's locale id and writes no text for it (``app_strings.py``)."""
    at, icon = _first_badge(use)
    if at is None:
        return None
    if icon is None or icon.get("form", "badge") != "badge" or icon.get("xpath"):
        return False
    texts = icon.get("text") or {}
    if not isinstance(texts, dict):
        return None
    langs = [code for code in at.app.doc.get("langs") or [] if isinstance(code, str)] or ["en"]
    shown = [texts.get(lang, texts.get(langs[0])) for lang in langs]
    return not any(isinstance(text, str) and text for text in shown)


def badge_calculation_untyped(use, manifest):
    """``menus-and-case-lists/badge-calculation-outside-typed-values``: a first badge's calculation Nova's reader
    cannot bind to a typed value on the worker's menu. Nova prints every calculation it sends from a typed value
    (``lib/commcare/menuBadge.ts``), so an app Nova sends holds none; on an app made in CommCare HQ only Nova's
    reader settles it (None), and on one the corpus holds it read it (``App.read``)."""
    at, icon = _first_badge(use)
    if at is None:
        return None
    if icon is None or icon.get("form", "badge") != "badge" or not icon.get("xpath"):
        return False
    return None if at.app.authored and not at.app.read else False


def mirror_form_links_on_survey_listing(use, manifest):
    """``menus-and-case-lists/mirror-form-deep-links-on-a-menu-listing-survey-forms``: a menu listing another menu's
    forms (``ShadowModule``) holding deep links to single forms (``form_session_endpoints``) where the menu it lists
    tracks no cases (``case_type`` empty, HQ's ``is_surveys``). HQ's menu settings page sends those links with every
    save but renders the ``session_endpoint_id`` field its save reads only in the Advanced panel, which
    ``views/modules.py::get_module_view_context`` hides on such a menu, so ``edit_module_attr`` raises. None where the
    listed menu is no menu of the app."""
    at = _json(use)
    if at is None or at.key != "form_session_endpoints":
        return None
    links = at.value
    if not isinstance(links, list) or not links:
        return False
    source = at.app.modules_by_id.get(at.owner.get("source_module_id"))
    if source is None:
        return None
    return not source.get("case_type")


def shadow_version_one(use, manifest):
    """``menus-and-case-lists/shadowmodule-version-1-or-key-absent-model-default-1``: a menu listing another menu's
    forms (``ShadowModule``) whose ``shadow_module_version`` is 1, the retiring version HQ's model defaults to
    (``models/modules.py::ShadowModule.shadow_module_version``), whose behaviour HQ keys on ``== 1``; Nova writes
    version 2. Version 1 and an absent key are HQ's default and no use, so every use is outside the class."""
    at = _json(use)
    if at is None or at.key != "shadow_module_version":
        return None
    return at.value == 1


def shadow_endpoint_id_padded(use, manifest):
    """``menus-and-case-lists/a-shadow-menu-s-own-or-mirror-form-endpoint-id-with-surrounding``: a listing menu's own
    deep link id, or one of its forms' (``ShadowFormEndpoint``), with whitespace around it: HQ's shadow save checks
    the stripped id and stores it as typed (``views/modules.py::set_shadow_module_and_form_session_endpoint``). In a
    suite an endpoint's ``id`` says nothing of the menu it came from, so a padded one there is left open (None)."""
    at = _json(use)
    if at is not None:
        value = at.value
        return isinstance(value, str) and value != value.strip()
    at = _xml(use)
    if at is None or at.attribute is None:
        return None
    value = at.element.get(at.attribute) or ""
    return None if value != value.strip() else False


def navigation_condition_untyped(use, manifest):
    """``menus-and-case-lists/navigation-condition-outside-typed-worker-context``: a menu's or a form's display
    condition Nova's reader cannot bind to a typed condition on the worker's route. Nova prints every condition it
    sends from a typed one (``lib/commcare/suite/displayConditions.ts``), so an app Nova sends holds none; on an app
    made in CommCare HQ only Nova's reader settles it (None), and on one the corpus holds it read it
    (``App.read``)."""
    at = _json(use)
    if at is None:
        return None
    if at.key not in ("module_filter", "form_filter") or not at.value:
        return False
    return None if at.app.authored and not at.app.read else False

VALUE_CLASSES = {
    "expressions-and-data/bare-fingerprint-query-without-a-supplier": bare_fingerprint_query_without_supplier,
    "application-and-settings/menu-layout-outside-editor-choices": menu_layout_outside_choices,
    "menus-and-case-lists/module-layout-outside-editor-choices": menu_layout_outside_choices,
    # Questions
    "questions/connect-deliveries-share-receiver-key": connect_colliding_activities({'ConnectDeliverUnit'}),
    "questions/connect-repeats-module-completion-key": connect_colliding_activities({'ConnectLearnModule'}),
    "questions/several-connect-assessment-blocks-in-one-form-or-one-inside-a": connect_colliding_activities({'ConnectAssessment'}),
    "questions/connect-deliver-unit-and-task-in-one-form": connect_colliding_activities({'ConnectDeliverUnit', 'ConnectTask'}),
    "questions/connect-forwarded-ancestor-name": connect_forwarded_ancestor_name,
    "questions/connect-unit-id-changed-by-form-editor": connect_id_changes,
    "questions/a-connect-learn-module-or-task-id-longer-than-50-characters-or": connect_id_over_width,
    "questions/connect-value-that-the-editor-clears": connect_inline_calculation,
    "questions/connect-assessment-without-score": connect_missing_score,
    "questions/connect-estimate-outside-receiver-range": connect_estimate_outside_column,
    "questions/connect-block-text-read-as-an-instance": connect_text_instance,
    "questions/connect-work-area-update-photo-not-forwarded": connect_photo_not_forwarded,
    "questions/connect-work-area-update": connect_work_area_changed_by_editor,
    "questions/other-h-head-children-whose-local-name-or-a-descendant-s-core-or": head_child,
    "questions/authored-orx-pollsensor": authored_pollsensor,
    "questions/type-on-a-savetocase-property-leaf-a-create-update-or-index": savetocase_leaf_type,
    "questions/a-select-whose-bind-type-is-neither-a-choice-type-nor-a-string": non_choice_type_on_select,
    "questions/secret-with-a-numeric-bind-type": numeric_type_on_secret,
    "questions/input-whose-bind-type-vellum-does-not-write-xsd-decimal-xsd": type_vellum_does_not_write,
    "questions/an-input-whose-bind-has-no-type-with-numeric-or-numbers-ignoring": _untyped_numeric("input"),
    "questions/a-secret-whose-bind-has-no-type-with-numeric-or-numbers-ignoring": _untyped_numeric("secret"),
    "questions/long-xsd-long": long_input,
    "questions/media-form-missing-in-default-language": media_missing_in_default,
    "questions/long-qrcode-or-tts-form-missing-in-default-language": label_text_missing_in_default,
    "questions/video-inline-as-the-only-content-of-a-help-text": inline_video_on_empty_help,
    "questions/empty-media-form-beside-a-translated-file": media_blank_beside_file,
    "questions/intent-id-naming-an-odkx-intent-that-no-callout-question-writes": orphan_android_action,
    "questions/intent-id-on-any-input-naming-no-odkx-intent-in-the-form": missing_android_action,
    "questions/android-app-callout-that-cannot-be-recreated": unreproducible_android_question,
    "questions/print-callout-class-org-commcare-dalvik-action-print-extra-cc": print_callout,
    "questions/input-readonly-true-control-attribute": readonly_input,
    "questions/jr-imagedimensionscaledmax-that-is-not-an-integer-or-is-greater": invalid_image_dimension,
    "questions/upload-with-any-other-mediatype-or-none": other_upload_mediatype,
    "questions/a-default-value-s-setvalue-whose-event-does-not-match-where-the": default_event_mismatching_placement,
    "questions/setvalue-event-xforms-value-changed-authored-xforms-revalidate": form_level_setvalue,

    "questions/undeclared-choice-instance-outside-hq-scan": itemset_undeclared_unscanned_source,
    "questions/itemset-introduces-an-unbound-repeat": itemset_changes_repeat_ancestry,
    "questions/itemset-position-called-on-a-number": itemset_position_of_number,
    "questions/savetocase-owner-condition-on-an-aliased-create": conditioned_aliased_create_owner,
    "questions/savetocase-link-name-changes-actions-on-save": index_name_adds_action,
    "questions/savetocase-reaches-registration-case-before-managed-create": save_to_case_before_managed_registration,
    "questions/savetocase-link-bind-lost-on-save": index_period_loses_bind,
    "questions/savetocase-link-name-outside-nova-s-identifier-grammar": unicode_index_name_loses_bind,
    "questions/savetocase-create-at-the-form-root-whose-authored-case-id-xpath": savetocase_blank_create_id,
    "questions/default-other-than-blank-on-a-capture-question": default_other_than_blank_on_a_capture_question,
    "questions/actions-nested-inside-controls": action_nested_in_control,
    "questions/unknown-namespace-model-children-named-itext-instance-bind": foreign_namespace_model_child,
    "questions/jr-count-naming-a-node-in-a-secondary-instance-or-no-node": count_outside_form_data,
    "questions/jr-count-naming-a-decimal-question": count_from_decimal_question,
    "questions/jr-count-naming-any-other-question-kind-text-barcode-multi": count_from_other_question,
    "questions/jr-count-naming-a-hidden-value-whose-calculate-is-not-an-integer": count_from_non_integer_hidden_value,
    "questions/any-other-single-string-no-row-names-that-holds-a-value-android": android_inside_match_other,
    "questions/question-id-failing-the-grammar-or-meta-in-any-case": invalid_question_id,
    "questions/two-sibling-data-nodes-with-one-name": sibling_with_one_name,
    "questions/hidden-value-with-children": hidden_value_with_children,
    "questions/validation-on-a-hidden-value": validation_on_hidden_value,
    "questions/a-question-other-than-a-group-or-repeat-whose-data-node-has": question_with_children,
    "questions/default-data-value-datavalue-instance-text": default_data_value,
    "questions/hand-written-case-block-without-vellum-role-incl-a-root-data": hand_written_case_block,
    "questions/attachment-inside-a-savetocase-block": attachment_in_save_to_case,
    "questions/savetocase-child-lost-on-editor-save": extra_save_to_case_child,
    "questions/savetocase-block-outside-nova-s-own-block-shape": required_in_save_to_case,
    "questions/savetocase-expressions-outside-nova-s-typed-vocabularies-case-id": ambiguous_save_to_case_name,
    "questions/authored-data-meta-block": authored_meta_block,
    "questions/a-root-question-commcare-usercase-in-a-form-with-usercase": usercase_root_question,
    "questions/choice-value-with-whitespace-empty-or-duplicated": choice_value_refused_by_vellum,
    "questions/choice-value-read-as-an-instance": choice_value_read_as_an_instance,
    "questions/jr-noaddremove-without-jr-count": no_add_remove_without_count,
    "questions/user-controlled-repeat-inside-a-question-list-a-group-whose": user_repeat_in_field_list,
    "questions/a-count-that-depends-on-the-rows-it-creates-through-calculations": count_reading_its_rows,
    "questions/model-iteration-repeat-nested-in-another-repeat-of-any-kind": model_iteration_nested,
    "questions/model-iteration-repeat-allowing-insertion-after-a-hidden-first-row": model_iteration_hides_earlier_row,
    "questions/model-iteration-repeat-under-an-ancestor-that-core-s-load-can": model_iteration_under_late_relevance,
    "questions/model-iteration-repeat-whose-query-reads-a-form-answer-that-is": model_iteration_reading_blank_answer,
    "questions/relevance-bound-on-the-savetocase-node-itself": relevance_on_save_to_case,
    "questions/constraint-on-savetocase-case-leaves": constraint_in_save_to_case,
    "questions/create-case-id-live-calculate-outside-a-repeat": live_create_id,
    "questions/close-the-worker-record-in-save-to-case": save_to_case_closes_worker_record,
    "questions/a-savetocase-retype-of-the-worker-s-record": worker_record_retype,
    "questions/savetocase-create-close-or-link-of-commcare-user-or-type-user": reserved_save_to_case_type,
    "questions/bind-calculate-on-a-visible-question": calculate_on_shown_question,
    "questions/bind-on-an-attribute-path-not-owned-by-a-plugin-savetocase-model": attribute_bind_no_plugin_owns,
    "questions/bind-whose-path-names-the-data-root-itself-data-data-or-a": bind_on_data_root,
    "questions/a-second-default-setvalue-on-one-question": second_default,
    "questions/default-setvalues-in-an-order-a-save-in-the-form-builder-changes": order_a_save_changes,
    "questions/data-root-uiversion-other-than-1-or-absent": data_root_ui_version,
    "questions/requiredcondition-differing-from-a-present-non-false-required": required_condition_differing,
    "questions/validation-message-without-a-validation-condition": message_without_condition,
    "questions/literal-jr-constraintmsg-text-no-itext": literal_validation_message,
    "questions/bind-readonly": authored_readonly,
    "questions/lookup-choice-reference-the-form-editor-cannot-keep": form_itemset_ref_uneditable,
    "questions/itemset-label-jr-itext-field": itemset_label_itext,
    "questions/markdown-form-differing-from-the-default-text": markdown_differing,
    "questions/a-label-with-a-markdown-form-in-some-languages-only-as-hq-s-bulk": markdown_in_some_languages,
    "questions/an-explicitly-blank-value-in-the-first-language-where-another-holds-text": blank_in_the_first_language,
    "questions/a-markdown-form-in-a-form-whose-text-formatting-is-off": markdown_with_formatting_off,
    "questions/itext-entry-referenced-only-from-jr-itext-in-an-expression": itext_read_only_in_expressions,
    "questions/itext-pragma-entries-pragma-form-descriptor-pragma-skip-full": unreferenced_pragma,
    "questions/an-appearance-holding-such-whitespace-that-some-runtime-reads": appearance_whitespace_read_otherwise,
    "questions/any-other-multi-token-string-holding-a-token-no-runtime-reads-on": appearance_token_no_runtime_reads,
    "questions/a-per-row-token-the-first-token-web-apps-per-row-pattern-matches-does": per_row_without_leading_digits,
    "questions/a-per-row-token-the-first-token-web-apps-per-row-pattern-matches-starts": (
        per_row_holding_another_read_value
    ),
    "questions/a-case-variant-of-numeric-short-or-ethiopian-as-the-whole": case_variant_read_differently,
    "questions/data-parent-crossing-a-repeat": data_parent_crossing_a_repeat,
    "questions/data-parent-at-the-form-root-under-a-grouped-control": data_parent_at_the_form_root,
    "questions/data-parent-on-a-group-or-repeat": data_parent_on_a_group_or_repeat,
    "questions/any-other-bind-id-named-by-a-control-s-bind": other_bind_id,
    "questions/label-big-image": _big_image("label"),
    "questions/choice-big-image": _big_image("choice"),
    # Application and settings
    "application-and-settings/34p-hq-build-spec-below-nova-s-floor": below_floor,
    "application-and-settings/50pp-hq-location-fixture-restore-only-hierarchical-fixture": only_hierarchical_fixture,
    "application-and-settings/a-non-empty-langs-code-outside-that-grammar-or-repeated": invalid_or_repeated_code,
    "application-and-settings/translations-key-that-is-no-locale-record-under-its-own-name": (
        translation_key_not_its_own
    ),
    "application-and-settings/logo-refs-slot-path-other-than-the-uploader-s-jr-file-commcare": path_not_from_uploader,
    "application-and-settings/profile-custom-properties-any-other-entry-incl-formplayer-keys": custom_property_other,
    "application-and-settings/repeated-android-app-dependency": repeated_android_app,
    "application-and-settings/profile-properties-or-features-dependencies-value-outside-its": setting_outside_choices,
    "application-and-settings/profile-features-sense-true-or-profile-properties-cc-entry-mode": (
        sense_or_review_entry_mode
    ),
    # Forms and case writes
    "forms-and-case-writes/form-name-read-as-an-instance": form_name_read_as_an_instance,
    "forms-and-case-writes/form-type-other-than-the-form-s-own-kind": form_type_of_another_kind,
    "forms-and-case-writes/form-requires-referral": referral,
    "forms-and-case-writes/form-requires-none-with-child-cases-but-no-open": child_cases_without_open,
    "forms-and-case-writes/subcases-reference-id-invalid-xml-name": invalid_built_basic_index,
    "forms-and-case-writes/subcases-ineffective-reference-id-invalid-xml-name": invalid_ineffective_basic_index,
    "forms-and-case-writes/subcases-reference-id-invalid-name": invalid_basic_index_name,
    "forms-and-case-writes/subcases-reference-id-outside-android-floor": basic_index_outside_android_floor,
    "forms-and-case-writes/subcases-relationship-extension": extension,
    "forms-and-case-writes/subcases-repeat-context-other-than-the-name-question-s-innermost": (
        not_name_question_repeat
    ),
    "forms-and-case-writes/a-load-or-open-action-s-case-tag-containing-which-the-advanced": tag_with_slash,
    "forms-and-case-writes/case-tag-blank-on-a-non-auto-select-action": blank_tag,
    "forms-and-case-writes/case-tag-of-a-non-auto-select-action-failing-actions-js": tag_failing_editor_check,
    "forms-and-case-writes/case-actions-using-the-same-tag": case_actions_using_the_same_tag,
    "forms-and-case-writes/worker-record-selection-with-another-case-type": worker_mode_with_another_type,
    "forms-and-case-writes/automatic-choice-with-an-unknown-mode": unknown_auto_mode,
    "forms-and-case-writes/automatic-table-choice-without-its-table-or-column": table_choice_without_its_source,
    "forms-and-case-writes/opening-values-sharing-a-physical-session-name": opening_values_sharing_a_session_name,
    "forms-and-case-writes/automatic-connection-to-a-load-renamed-by-its-parent": automatic_connection_renamed_by_parent,
    "forms-and-case-writes/loadupdateaction-preload-or-case-properties-property-with-on-a": (
        slash_property_on_indexed_load
    ),
    "forms-and-case-writes/loadupdateaction-case-index-on-an-auto-selected-load-or-on-the": (
        index_on_auto_select_or_first_load
    ),
    "forms-and-case-writes/loadupdateaction-case-index-tag-naming-a-load-other-than-the-one": (
        tag_names_other_than_previous_load
    ),
    "forms-and-case-writes/load-index-name-no-worker-runs-in-the-list-filter": load_index_name_fails,
    "forms-and-case-writes/load-index-name-a-worker-runs-that-nova-does-not-hold": load_index_name_runs,
    "forms-and-case-writes/advancedopencaseaction-case-properties-key-with-parent-p": open_action_slash_key,
    "forms-and-case-writes/a-write-of-the-worker-s-record-to-a-key-no-worker-property-takes": worker_record_key,
    "forms-and-case-writes/two-or-more-open-actions-whose-repeat-context-is-one-repeat": shared_block_in_repeat,
    "forms-and-case-writes/advancedopencaseaction-repeat-context-other-than-the-name": (
        open_action_not_name_question_repeat
    ),
    "forms-and-case-writes/advancedopencaseaction-case-indices-naming-its-own-or-a-later": (
        tag_names_own_or_later_open_action
    ),
    "forms-and-case-writes/an-advanced-open-action-s-index-to-a-load-whose-datum-hq-renames": load_with_renamed_datum,
    "forms-and-case-writes/an-auto-select-load-with-a-blank-mode-or-a-blank-case-type": (
        auto_select_blank_mode_or_case_type
    ),
    "forms-and-case-writes/auto-select-mode-case-naming-itself-a-later-load-or-an-open": (
        auto_select_case_not_an_earlier_load
    ),
    "forms-and-case-writes/show-product-stock-true-or-a-non-empty-product-program": commtrack_on,
    "forms-and-case-writes/extra-actions-load-update-cases-show-product-stock-true-or-a-non": shadow_commtrack_on,
    "forms-and-case-writes/advancedform-schedule-with-enabled-true-visits-transition": schedule_enabled,
    "forms-and-case-writes/a-parent-load-tag-not-repeated-in-extra-actions-where-the-parent": (
        shadow_parent_tag_not_repeated
    ),
    "forms-and-case-writes/shadow-parent-form-id-naming-a-basic-form-or-another-shadowform": basic_or_shadow_parent,
    "forms-and-case-writes/caseindex-relationship-question-inside-a-repeat": relationship_question_in_repeat,
    "forms-and-case-writes/caseindex-relationship-question-relationship-question-the-index-naming-an": (
        question_relationship_to_open_action
    ),
    "forms-and-case-writes/caseindex-relationship-question-on-an-index-to-a-load-that": (
        question_relationship_after_open_action_index
    ),
    "forms-and-case-writes/an-advanced-open-action-indexed-to-an-open-action-that-has-a-neither": (
        outside_parent_repeat
    ),
    "forms-and-case-writes/update-case-condition-never-on-a-follow-up-with-no-other-active": (
        update_never_followup_alone
    ),
    "forms-and-case-writes/update-key-with-any-other-index-segment-or-user-where-the": unrecognized_index_key,
    "forms-and-case-writes/an-update-key-with-an-index-segment-on-a-form-that-opens-its": index_key_on_opened_case,
    "forms-and-case-writes/any-other-usercase-preload": usercase_preload_other,
    "forms-and-case-writes/a-source-only-record-load-with-no-equivalent-editable-initial-value": source_only_record_load,
    "forms-and-case-writes/case-preload-into-a-question-outside-any-repeat-in-a-multi-select-module": (
        multi_select_top_level
    ),
    "forms-and-case-writes/case-references-data-save-differing-from-that-computation": save_differing_from_vellum,
    "forms-and-case-writes/a-basic-form-s-own-case-s-close-or-open-condition-on-another": (
        own_case_condition_not_offered_or_quoted
    ),
    "forms-and-case-writes/a-subcase-or-advanced-action-condition-on-a-question-the-picker": (
        subcase_or_advanced_condition_not_offered
    ),
    "forms-and-case-writes/an-open-close-child-case-or-advanced-action-condition-with": answer_with_apostrophe,
    "forms-and-case-writes/a-case-write-name-or-preload-on-a-question-the-picker-does-not": (
        question_not_offered_by_picker
    ),
    "forms-and-case-writes/basic-case-owner-written-from-a-datetime-answer": basic_owner_from_root_datetime,
    "forms-and-case-writes/update-from-an-upload-question-attachment-mode": upload_question,
    "forms-and-case-writes/subcase-of-the-module-s-own-case-type-in-a-project-space-with": (
        own_case_type_where_same_type_unindexed
    ),
    "forms-and-case-writes/subcases-on-such-a-form-in-an-app-that-shares-cases-where-a": (
        multi_select_case_sharing_without_owner
    ),
    "forms-and-case-writes/form-links-datums-that-leave-the-target-s-case-id-empty": target_case_id_left_empty,
    "forms-and-case-writes/form-links-datums-with-other-names-or-on-a-module-target": (
        other_datum_names_or_module_target
    ),
    "forms-and-case-writes/form-links-target-any-other-module": other_module_target,
    "forms-and-case-writes/any-other-post-form-workflow-outside-the-offered-set-previous": not_offered,
    "forms-and-case-writes/post-form-workflow-fallback-module-parent-module-or-previous": (
        not_offered_under_conditional_link
    ),
    "forms-and-case-writes/session-endpoint-id-not-a-slug-fixed-point-or-duplicated": not_a_slug_or_duplicated,
    "forms-and-case-writes/any-other-undeclared-key": undeclared_key_no_row_names,
    # Case search
    "case-search/default-order-with-an-unmapped-comparison": default_order_unmapped_comparison,
    "case-search/a-related-record-property-only-devices-hold": related_case_device_only_property,
    "case-search/an-x-commcare-custom-related-case-property-entry-together-with": related_case_property_twice,
    "case-search/x-commcare-custom-related-case-property-in-two-default-filters": related_case_property_in_two_filters,
    "case-search/default-properties-entry-keyed-x-commcare-data-registry": data_registry_key,
    "case-search/data-registry-data-registry-workflow-additional-registry-cases": registry_named,
    "case-search/default-properties-entry-keyed-x-commcare-endpoint-id": endpoint_id_key,
    "case-search/default-properties-entry-with-no-defaultvalue-hq-stores-an-empty": missing_default_value,
    "case-search/native-filter-value-outside-screen-scope": native_filter_unbound_value,
    "case-search/search-button-display-condition-reading-what-the-case-list-does-not-load": (
        search_button_reads_what_the_list_does_not_load
    ),
    "case-search/that-entry-together-with-blacklisted-owner-ids-expression": blacklisted_owner_ids_twice,
    "case-search/a-default-filter-and-a-search-property-sharing-one-name": shared_by_filter_and_prompt,
    "case-search/legacy-address-input-without-address-appearance": legacy_address_input_without_appearance,
    "case-search/address-picker-name-begins-with-a-digit": address_picker_name_begins_with_a_digit,
    "case-search/address-picker-name-web-apps-cannot-select": address_picker_name_web_apps_cannot_select,
    "case-search/appearance-address-with-required-or-validations": address_with_required_or_validations,
    "case-search/required-or-validation-test-outside-what-nova-types": missing_answers_in_search_check,
    "case-search/xpath-query-condition-nova-s-checker-refuses": missing_answers_in_search_filter,
    "case-search/hidden-together-with-required-or-validations": hidden_with_required_or_validations,
    "case-search/additional-record-type-without-menu": additional_record_type_without_menu,
    "case-search/search-group-layout-unreadable": search_group_layout_unreadable,
    "case-search/search-heading-name-or-key-outside-nova-s-grammar": search_heading_name_or_key_outside_grammar,
    "case-search/search-group-heading-unreadable": search_group_heading_unreadable,
    "case-search/allow-blank-value-on-a-prompt-named-owner-id": allow_blank_beside_the_owner,
    "case-search/validations-1": later_validations,
    "case-search/input-select1-select-commcare-reports-itemset-mobile-ucr": mobile_ucr_reports,
    "case-search/input-no-runtime-names": input_no_runtime_names,
    "case-search/receiver-expression-on-a-prompt-whose-editor-appearance-is": receiver_on_another_appearance,
    "case-search/case-itemset-without-an-editor-source": case_search_case_itemset_without_editor_source,
    "case-search/itemset-nodeset-other-than-a-table-s-item-list": case_search_choice_without_editor_binding,
    "case-search/choice-nodes-from-a-missing-lookup-column": case_search_choice_nodes_from_a_missing_lookup_column,
    "case-search/choice-binding-does-not-name-the-lookup-root": case_search_lookup_root_is_wildcard,
    "case-search/choice-binding-climbs-to-a-parent": case_search_choice_binding_climbs_to_a_parent,
    "case-search/choice-projection-fixture-is-not-loaded": case_search_choice_projection_fixture_is_not_loaded,
    "case-search/choice-translation-key-label-closes-early": case_search_choice_translation_key_closes_early,
    "case-search/address-subscription-prevents-web-search-from-opening": address_subscription_prevents_web_search_opening,
    "case-search/receiver-expression": address_receive_outside_selector,
    "case-search/address-receiver-uses-a-reserved-component-name": address_receiver_reserved_component,
    "case-search/address-receiver-matching-a-picker-without-a-component": address_receive_without_component,
    "case-search/search-button-label-any-other-value": other_search_button_label,
    "case-search/workflow-legacy-classic-auto-launch-false-in-an-app-with": list_first_with_web_apps,
    "case-search/a-prompt-that-reaches-hq-as-its-own-key-named-as-a-config-keys": reserved_request_key,
    "case-search/property-names-operators-or-function-names-computed-at-runtime": runtime_query_structure,
    # Menus and case lists
    "menus-and-case-lists/module-unique-id-missing": missing_module_id,
    "menus-and-case-lists/case-type-commcare-user-or-user-owner-mapping-case-on-a-basic": (
        reserved_word_on_a_basic_module
    ),
    "menus-and-case-lists/case-type-outside-the-menu-page-s-grammar": case_type_outside_the_menu_page,
    "menus-and-case-lists/module-or-mirror-form-endpoint-id-that-is-not-a-slugify-fixed": not_a_slugify_fixed_point,
    "menus-and-case-lists/two-endpoints-sharing-an-id-module-case-list-form-or-mirror-form": (
        shared_with_another_endpoint
    ),
    "menus-and-case-lists/module-task-list-show-true": task_list_shown,
    "menus-and-case-lists/auto-select-case-true-on-a-basic-module-an-advanced-form-s-load": (
        auto_select_on_a_load_target
    ),
    "menus-and-case-lists/shadowmodule-case-list-show-true": shown_on_a_shadow_module,
    "menus-and-case-lists/module-filter-false-on-a-menu-something-opens": filter_off_the_menu_on_a_destination,
    "menus-and-case-lists/15-address-popup": format_reader("address-popup"),
    "menus-and-case-lists/17-picture": format_reader("picture"),
    "menus-and-case-lists/18-audio": format_reader("audio"),
    "menus-and-case-lists/22-graph": format_reader("graph"),
    "menus-and-case-lists/23-image-cc-case-image": format_reader("image"),
    "menus-and-case-lists/model-product": product,
    "menus-and-case-lists/advancedmodule-product-details-differing-from-the-default": differs_from_the_default,
    "menus-and-case-lists/16p-clickable-icon-with-an-empty-endpoint-action-id-on-the-case": clickable_icon_list_empty,
    "menus-and-case-lists/16pp-clickable-icon-on-the-case-detail-whatever-its-endpoint": clickable_icon_on_detail,
    "menus-and-case-lists/clickable-icon-with-an-unusable-form-endpoint": clickable_icon_unusable,
    "menus-and-case-lists/21p-translatable-enum-key-outside-a-za-z0-9": translatable_enum_key_grammar,
    "menus-and-case-lists/translatable-text-on-owner-name": translatable_text_on_owner_name,
    "menus-and-case-lists/translatable-enum-on-a-column-that-is-not-a-calculated-property-relation-offers": (
        translatable_enum_over_relation
    ),
    "menus-and-case-lists/5p-enum-key-containing": enum_xml_special_key,
    "menus-and-case-lists/an-enum-enum-image-conditional-enum-or-translatable-enum-column": mapping_with_shared_key,
    "menus-and-case-lists/2p-date-any-other-date-format": date_with_another_pattern,
    "menus-and-case-lists/3p-time-ago-other-interval": time_ago_with_another_interval,
    "menus-and-case-lists/a-geo-column-without-the-column-it-depends-on": geo_without_dependency,
    "menus-and-case-lists/24p-filter-otherwise": filter_changes_the_build,
    "menus-and-case-lists/more-than-one-address-column-or-more-than-one-image-or-geo": several_of_one_format_basic,
    "menus-and-case-lists/more-than-one-image-or-geo-column-of-the-same-format-in-a-detail": (
        several_of_one_format_advanced
    ),
    "menus-and-case-lists/field-failing-details-utils-js-isvalidpropertyname-non": fails_property_name_check,
    "menus-and-case-lists/property-x-or-prefix-x-with-a-prefix-hq-registers-no-generator": explicit_property_prefix,
    "menus-and-case-lists/case-id-as-a-property-column-s-field": case_id_element,
    "menus-and-case-lists/custom-tile-column-with-grid-null-unplaced": null_on_unplaced_tile,
    "menus-and-case-lists/custom-tile-font-size-null": null_font_size_on_tile,
    "menus-and-case-lists/custom-tile-cells-covering-the-same-square": overlapping_tile_cells,
    "menus-and-case-lists/custom-tile-cell-outside-the-grid": tile_cell_outside_the_grid,
    "menus-and-case-lists/detail-tab-child-type-no-form-of-its-menu-s-case-type-adds": tab_child_type_no_form_adds,
    "menus-and-case-lists/custom-tile-cell-below-the-rows-hq-s-page-offers": tile_cell_below_the_offered_rows,
    "menus-and-case-lists/horizontal-align-null-on-a-placed-custom-tile-column": null_alignment_on_placed_tile,
    "menus-and-case-lists/detail-case-tile-template-person-simple": person_simple_on_list,
    "menus-and-case-lists/long-detail-non-custom-tile": not_custom_on_detail,
    "menus-and-case-lists/field-and-a-differing-sort-calculation-on-any-other-column": (
        beside_a_field_on_another_format
    ),
    "menus-and-case-lists/short-columns-empty-on-a-module-another-module-s-active-parent": (
        empty_short_detail_another_selects_from
    ),
    "menus-and-case-lists/case-list-form-return-search-needs-the-created-case": (
        registration_return_search_needs_created_case
    ),
    "menus-and-case-lists/case-list-form-post-form-workflow-default-on-a-multi-select-host": (
        default_on_multi_select_host
    ),
    "menus-and-case-lists/put-in-root-session-endpoint-id-or-inline-search-or-an-end-of": (
        put_in_root_beside_an_endpoint_inline_search_or_form_return
    ),
    "menus-and-case-lists/case-list-session-endpoint-id-on-a-put-in-root-module": (
        case_list_endpoint_on_a_put_in_root_module
    ),
    "menus-and-case-lists/form-filter-reading-the-case-on-a-screen-that-chooses-no-case-first": (
        form_filter_reads_case_off_a_case_first_screen
    ),
    "menus-and-case-lists/any-module-under-a-training-menu": names_a_training_module,
    "menus-and-case-lists/any-other-module-under-a-shadow-menu": names_a_shadow_module,
    "menus-and-case-lists/child-menu-deeper-than-one-tier-grandchild": grandchild,
    "menus-and-case-lists/module-with-is-training-module-true-training-menu-root-training": training_module,
    "menus-and-case-lists/detail-custom-xml-non-empty": active_detail_customization,
    "menus-and-case-lists/detail-custom-variables-dict-non-empty": active_detail_customization,
    "menus-and-case-lists/custom-assertions-module-non-empty": custom_assertions_non_empty,
    "menus-and-case-lists/parent-select-module-id-naming-a-multi-select-module-or-an": names_a_multi_select_module,
    "menus-and-case-lists/parent-select-naming-a-survey-module-on-a-child-that-shows-its": names_a_survey_module,
    "menus-and-case-lists/detail-max-select-value-of-0-or-below-1-on-a-multi-select-basic": zero_or_below_minus_one,
    "menus-and-case-lists/detail-filter-failing-etree-xpath-dummy-filter": fails_filter_xpath_check,
    "menus-and-case-lists/detail-filter-value-outside-predicate": outside_row_predicate,
    "menus-and-case-lists/usexpathexpression-field-xpath-outside-valueexpression": outside_calculated_row,
    "menus-and-case-lists/any-other-undeclared-key": undeclared_key_no_row_names,
    "menus-and-case-lists/shared-form-menu-with-an-unavailable-source-form": unavailable_source_form,
    "menus-and-case-lists/shared-form-menus-with-incomplete-submenus": incomplete_shared_submenus,
    "menus-and-case-lists/first-menu-registration-return-without-a-compatible-case": (
        first_menu_registration_return_otherwise
    ),
    "forms-and-case-writes/function-datum-endpoints-with-an-unavailable-supplier": function_datum_without_one_creation,
    "menus-and-case-lists/custom-icon-form-other-than-badge": badge_form_other_than_badge,
    "menus-and-case-lists/badge-missing-localized-text": badge_without_text,
    "menus-and-case-lists/badge-calculation-outside-typed-values": badge_calculation_untyped,
    "menus-and-case-lists/navigation-condition-outside-typed-worker-context": navigation_condition_untyped,
    "menus-and-case-lists/shadowmodule-version-1-or-key-absent-model-default-1": shadow_version_one,
    "menus-and-case-lists/mirror-form-deep-links-on-a-menu-listing-survey-forms": mirror_form_links_on_survey_listing,
    "menus-and-case-lists/a-shadow-menu-s-own-or-mirror-form-endpoint-id-with-surrounding": shadow_endpoint_id_padded,
    # Expressions and data
    "expressions-and-data/inline-instance-content-inside-instance-no-src": inline_instance,
    "expressions-and-data/more-than-one-instance-without-an-id": unnamed_instances,
    "expressions-and-data/session-data-supply-point-id-anywhere-except-in-an-advanced-form": supply_point_datum,
    "expressions-and-data/session-data-datum-the-entry-does-not-supply": datum_not_supplied,
    "expressions-and-data/var-in-a-form-expression": var_in_form,
    "expressions-and-data/here-in-a-form": here_in_form,
    "expressions-and-data/case-module-slug-unrelated-parent-select-case": case_named_by_its_slug,
    "expressions-and-data/session-context-window-width-in-form-logic": window_width_in_form_logic,
    "expressions-and-data/jr-choice-name-on-a-lookup-itemset-select": choice_name_on_lookup,
    "expressions-and-data/declared-and-referenced-instance-with-an-unrecognized-src": referenced_unrecognized_source,
    "expressions-and-data/ledgerdb-vellum-id-ledger": ledger_read,
    "expressions-and-data/after-a-named-step-data-a-b": parent_after_named_step,
    "expressions-and-data/or-with-a-time-on-either-side-a-time-answer-property-or-string": time_operand,
    "expressions-and-data/results-read-in-form-expressions-reached-through-a-search-that": (
        non_inline_search_form("results")
    ),
    "expressions-and-data/search-input-read-in-form-expressions-reached-through-a-search": (
        non_inline_search_form("search-input")
    ),
    "expressions-and-data/legacy-search-input-read-after-the-query-in-the-results-detail": legacy_after_query,
    "expressions-and-data/search-input-results-read-before-a-search-loads-it": search_answers_read_before_a_search,
    "expressions-and-data/search-input-results-read-in-a-menu-s-display-condition-or-badge": (
        search_answers_read_in_a_menu_display
    ),
    "expressions-and-data/commtrack-locations-hierarchical": hierarchical_locations,
    "case-search/instance-name-containing-casedb-ledgerdb-fixture-or-session": _scope_reader(
        ("CaseSearch",), lambda at, config: any(part in (config.get("instance_name") or "") for part in ("casedb", "ledgerdb", "fixture", "session"))
    ),
    "case-search/results-name-outside-the-search-editor": _scope_reader(
        ("CaseSearch",), lambda at, config: bool(config.get("instance_name")) and not re.fullmatch(r"[A-Za-z]\w*", config["instance_name"])
    ),
    "case-search/p-whose-right-side-is-not-a-number-date-or-datetime-a-time-of": untyped_right_side,
    "case-search/date-opened-closed-on-or-last-modified-compared-with-any": non_date_value,
    "expressions-and-data/a-media-reference-with-no-file-on-a-slot-android-s-install": (
        android_verified_path_without_entry
    ),
    "expressions-and-data/a-media-reference-with-no-file-on-a-slot-a-runtime-draws": (
        media_reference_drawn_without_entry
    ),
    "menus-and-case-lists/mapping-condition-outside-predicate": mapping_condition_outside_predicate,
    "menus-and-case-lists/columns-above-the-first-tab-when-tabs-exist": columns_above_the_first_tab,
    "menus-and-case-lists/tab-display-condition-outside-its-case-scope": tab_condition_outside_case_scope,
    "menus-and-case-lists/detail-tab-without-a-resolvable-row-source": tab_without_a_resolvable_row_source,
    "menus-and-case-lists/form-context-expression-outside-its-case-scope": form_context_expression_outside_case_scope,
    "menus-and-case-lists/form-context-without-a-compatible-case-tile": form_context_without_a_compatible_tile,
    "menus-and-case-lists/two-different-values-for-the-same-form-context": competing_form_context_values,
    "menus-and-case-lists/sort-calculation-without-a-typed-value": independent_sort_without_scalar,
    "menus-and-case-lists/distance-sort-without-a-location-field": calculated_distance_without_property,
    "menus-and-case-lists/distance-on-a-calculation-without-coordinates": distance_without_coordinates,
    "menus-and-case-lists/distance-on-a-translated-calculated-field": distance_on_translated_calculation,
    "menus-and-case-lists/type-index-cache-and-index-order-2": sort_type_index,
    "expressions-and-data/image-tiff-heif": tiff_heif,
    "expressions-and-data/image-svg": svg_image,
    "expressions-and-data/audio-wav-that-is-not-8-or-16-bit-pcm": other_wav,
    "expressions-and-data/audio-3gp": audio_3gp,
    "expressions-and-data/audio-m4a-with-another-brand-isom-mp41-mp42-dash": audio_m4a_other_brand,
    "expressions-and-data/video-av1-mov-avi-ogg-theora-h-263-3gp": av1_mov_avi_theora_h263,
    "forms-and-case-writes/form-filter-using-fixture-value": fixture_value,
    # HELD-NEW classes beside an allowing class of their key, each decided by the use's own value
    "forms-and-case-writes/basic-update-key-with-an-unaddressable-uncased-letter": basic_update_key_with_unaddressable_letter,
    "forms-and-case-writes/basic-update-key-with-a-roman-numeral": basic_roman_numeral_update_editor_refusal,
    "forms-and-case-writes/update-key-holding-a-non-ascii-core-name-character": non_ascii_core_name_key,
    "forms-and-case-writes/root-open-index-unavailable-on-either-worker": root_open_index_writer_unavailable,
    "forms-and-case-writes/repeat-open-index-unavailable-on-either-worker": repeat_open_index_writer_unavailable,
    "forms-and-case-writes/index-identifier-outside-an-xml-element-name": index_identifier_outside_an_xml_name,
    "forms-and-case-writes/index-identifier-unaddressable-in-worker-xpath": index_identifier_unaddressable_in_worker_xpath,
    "case-search/prompt-key-outside-nova-s-name-grammar": prompt_key_outside_nova_s_name_grammar,
    "case-search/related-prompt-key-hq-s-search-cannot-read": related_prompt_key_hq_s_search_cannot_read,
    "case-search/related-prompt-key-hq-reads-as-several-conditions": related_prompt_key_hq_reads_as_several_conditions,
    "case-search/related-prompt-key-hq-reads-as-a-count-of-related-records": (
        related_prompt_key_hq_reads_as_a_count_of_related_records
    ),
    "case-search/prompt-key-containing-an-apostrophe": prompt_key_containing_an_apostrophe,
    "questions/data-root-name-that-workers-cannot-address": unaddressable_answer_root,
    "questions/answer-root-that-the-form-designer-reads-as-its-own-element": designer_reserved_answer_root,
    "menus-and-case-lists/null-entry-in-case-columns": null_in_case_columns,
    "menus-and-case-lists/callout-with-no-extras-or-no-responses": lookup_without_arguments,
    "menus-and-case-lists/lookup-on-the-long-detail-tabbed-or-not": lookup_on_long_detail,
    "menus-and-case-lists/lookup-enabled-lookup-action": lookup_outside_fixed_text,
    "menus-and-case-lists/lookup-extra-relative-without-case-context": lookup_extra_relative_without_case_context,
    "menus-and-case-lists/standalone-search-result-list-answer-without-web-apps": standalone_result_list_without_web_apps,
    "menus-and-case-lists/search-calculation-without-query": search_calculation_without_query,
    "menus-and-case-lists/lookup-extras-key-value": lookup_with_nonliteral_arguments,
    "menus-and-case-lists/lookup-case-id-result-without-a-header-map": lookup_missing_case_id_result_header,
    "menus-and-case-lists/lookup-result-mapping-without-an-expression": lookup_result_mapping_without_expression,
    "menus-and-case-lists/lookup-display-results-lookup-field-header-lookup-field-template": (
        lookup_with_result_column
    ),
    "menus-and-case-lists/detail-auto-select-true-on-a-single-select-basic-list": auto_select_on_a_single_basic_list,
    "menus-and-case-lists/detail-max-select-value-above-101-on-android-only-app": large_maximum_on_android_only_app,
    "menus-and-case-lists/detail-max-select-value-above-2147483647": multi_select_maximum_exceeds_java_int,
    "menus-and-case-lists/case-tile-group-uses-last-position": tile_group_uses_last_position,
    "menus-and-case-lists/case-tile-group-identifier-starts-with-a-hyphen": tile_group_index_starts_with_hyphen,
    "menus-and-case-lists/case-tile-group-identifier-with-interior-space": tile_group_index_has_interior_space,
    "menus-and-case-lists/case-tile-group-parent-step-after-index": tile_group_path_has_parent_step,
    "menus-and-case-lists/case-tile-group-path-through-a-scalar-index": tile_group_index_traverses_scalar,
    "menus-and-case-lists/case-tile-group-by-missing-connection-attribute": tile_group_by_missing_connection_attribute,
    "menus-and-case-lists/case-tile-group-identifier-with-unbalanced-delimiters": tile_group_identifier_unbalanced,
    "menus-and-case-lists/case-tile-group-identifier-outside-an-xml-element-name": (
        tile_group_identifier_outside_supported_connections
    ),
    "menus-and-case-lists/case-tile-group-header-rows-outside-core-integer": tile_group_header_rows_outside_core_integer,
    "menus-and-case-lists/column-reading-an-unknown-hash-property": column_hash_property,
    "menus-and-case-lists/child-menu-reading-a-grouped-root-case-its-root-never-asks-for": (
        child_menu_reading_an_unchosen_grouped_root_case
    ),
    "questions/submitted-node-consumed-as-case": submitted_case_answer,
    "questions/question-lock-the-designer-cannot-represent": unsupported_question_lock,
    "questions/ordinary-answer-in-stock-namespace": ordinary_stock_answer,
    "questions/submitted-namespace-the-form-designer-cannot-keep": namespace_the_designer_cannot_keep,
    "application-and-settings/build-profiles-invalid-language-subset": invalid_profile_languages,
}


# A positive class may need an observation beyond the use at its own source.
# It grants HELD only when that observation establishes the supported class.
POSITIVE_VALUE_CLASSES = {
    "questions/savetocase-update-key-nova-reserves-for-a-case-s-own-facts": reserved_save_to_case_key,
    "menus-and-case-lists/menu-order-that-separates-a-child-from-its-parent": child_menu_separated_from_its_parent,
    "menus-and-case-lists/case-list-form-on-a-module-whose-forms-do-not-all-require-a-case": (
        on_module_whose_forms_do_not_all_require_a_case
    ),
    "menus-and-case-lists/case-list-form-on-a-child-put-in-root-module-whose-parent-s-case": (
        on_child_whose_parent_registers_same_form
    ),
    "menus-and-case-lists/case-list-form-on-a-put-in-root-module-whose-case-list-is-a-tile": (
        on_display_only_module_with_tile_list
    ),
    "case-search/date-range-matching-a-related-case-property": related_date_range_prompt_key,
    "case-search/name-check-allows-both-quote-delimiters": name_check_allows_both_quote_delimiters,
    "application-and-settings/translations-generated-menu-icon-without-mapping": generated_menu_icon_without_mapping,
    "application-and-settings/translations-generated-menu-icon-only-in-media-map": generated_menu_icon_only_in_media_map,
    "application-and-settings/translations-generated-menu-audio-only-in-media-map": generated_menu_audio_only_in_media_map,
    "application-and-settings/translations-generated-menu-audio-outside-installation-languages": generated_menu_audio_outside_installation_languages,
    "application-and-settings/translations-generated-menu-icon-outside-installation-languages": generated_menu_icon_outside_installation_languages,
    "forms-and-case-writes/subcases-reference-id-unicode-writer": unicode_basic_index_name,
    "forms-and-case-writes/advanced-open-relationship-from-text-or-choice-answer": open_relationship_from_text_or_choice_answer,
    "forms-and-case-writes/advanced-open-relationship-from-unrestricted-text": (
        open_relationship_from_unrestricted_text
    ),
    "case-search/inline-search-true-with-auto-launch-false": inactive_inline_search_is_retained,
    "case-search/inline-preference-without-search-rows": inline_preference_without_search_rows,
    "menus-and-case-lists/advanced-inline-search-without-entry-query": root_advanced_inline_search_without_query,
    "forms-and-case-writes/subcases-condition-never": subcase_never,
    "forms-and-case-writes/subcases-reference-id-any-other-value": custom_index_name,
    "application-and-settings/translations-generated-case-image": generated_case_image,
    "application-and-settings/translations-generated-navigation-icon-address": generated_navigation_icon_address,
    "application-and-settings/translations-generated-navigation-relative-icon-address": generated_relative_navigation_icon_address,
    "application-and-settings/translations-generated-navigation-relative-audio-address": generated_relative_navigation_audio_address,
    "application-and-settings/translations-generated-navigation-unresolved-icon-address": generated_unresolved_navigation_icon_address,
    "application-and-settings/translations-generated-navigation-local-address-without-file": generated_navigation_local_address_without_file,
    "application-and-settings/translations-generated-navigation-audio-without-local-reference": (
        generated_navigation_audio_without_local_reference
    ),
    "menus-and-case-lists/standalone-search-result-detail-without-its-offered-prompt": standalone_result_detail_without_prompt,
    "case-search/legacy-address-input-kept-as-address-appearance": legacy_address_input_kept_as_appearance,
    "case-search/address-picker-redundant-input": redundant_address_input,
    "menus-and-case-lists/invisible-text-in-a-web-apps-grouped-tile-body": invisible_in_web_apps_grouped_tile_body,
    "menus-and-case-lists/address-in-a-web-apps-grouped-tile-body": address_in_web_apps_grouped_tile_body,
    "case-search/field-key-without-a-search-heading": nonempty_unmatched_search_heading,
    "forms-and-case-writes/advanced-case-property-unicode-name": advanced_android_unicode_key,
    "forms-and-case-writes/basic-android-secondary-case-property-name": basic_secondary_android_unicode_key,
    "forms-and-case-writes/basic-android-case-property-name": basic_android_unicode_key,
    "forms-and-case-writes/basic-worker-android-case-property-name": basic_worker_android_unicode_key,
    "forms-and-case-writes/basic-child-android-case-property-name": basic_child_android_unicode_key,
    "forms-and-case-writes/basic-update-key-with-an-accented-latin-name": basic_accented_editor_mapping,
    "forms-and-case-writes/basic-update-key-with-a-cyrillic-letter": basic_cyrillic_editor_mapping,
    "case-search/a-commcare-sort-x-commcare-custom-related-case-property-or-case": request_config_key_runtime_value,
    "case-search/default-properties-entry-keyed-commcare-sort-x-commcare-custom": request_config_key_literal_value,
    "case-search/address-picker-receiver-on-a-search-screen": address_receiver_retains_suffix,
    "case-search/address-receiver-shared-with-a-choice-field": address_receiver_shared_with_choice,
    "case-search/address-receiver-combined-event-subscriptions": address_receiver_combined_events,
    "case-search/address-receiver-dormant-subscription": address_receiver_dormant_subscription,
    "case-search/address-receiver-single-choice-lookup-position": single_choice_receives_from_address,
    "case-search/allow-blank-value-on-a-hidden-prompt": allow_blank_on_a_hidden_prompt,
    "menus-and-case-lists/case-tile-group-by-connected-case-type": tile_group_by_connection_attribute,
    "menus-and-case-lists/case-tile-group-by-filtered-connection": tile_group_by_filtered_connection,
    "menus-and-case-lists/case-tile-group-reads-the-current-case": tile_group_reads_the_current_case,
    "menus-and-case-lists/case-tile-group-by-wildcard-or-position": tile_group_by_wildcard_or_position,
    "menus-and-case-lists/case-tile-group-web-apps-connection-name": tile_group_web_apps_connection_name,
    "menus-and-case-lists/case-tile-group-header-covers-all-cells": tile_group_header_covers_all_cells,
    "forms-and-case-writes/advanced-open-relationship-from-constrained-text": (
        open_relationship_from_constrained_text
    ),
    "forms-and-case-writes/advanced-open-relationship-from-unrestricted-text": open_relationship_from_unrestricted_text,
    "menus-and-case-lists/lookup-extra-with-a-fixed-integer-sum": lookup_with_native_integer_sum,
    "menus-and-case-lists/lookup-extra-reads-unloaded-session": lookup_extra_reads_unloaded_session,
    "menus-and-case-lists/lookup-extras-explicit-evaluation": lookup_with_forced_extras,
    "menus-and-case-lists/lookup-extras-ordered-protocol-rows": lookup_with_ordered_protocol_rows,
    "menus-and-case-lists/lookup-extras-global-calculations": lookup_with_generic_calculations,
    "menus-and-case-lists/lookup-case-row-result-expression": lookup_with_computed_result_key,
    "menus-and-case-lists/detail-filter-matching-the-direct-hosts-text": direct_host_text_filter,
    "menus-and-case-lists/detail-max-select-value-for-flat-close": bounded_flat_close_maximum,
    "case-search/address-picker-on-a-search-screen": ordinary_address_search_marker,
    "case-search/case-search-endpoint-id": configured_search_endpoint,
    "case-search/a-server-order-naming-a-property-nova-reserves": server_order_reserved_property,
    "case-search/a-server-order-naming-a-property-only-devices-hold": server_order_device_only_property,
    "case-search/default-filter-orders-the-records-the-search-sends": named_search_order,
    "case-search/default-filter-resets-order-with-index-fallback": default_filter_index_fallback,
    "expressions-and-data/companion-lookup-count": guarded_lookup_count_in_one_frame,
    "expressions-and-data/companion-lookup-counts": ordered_lookup_counts,
    "expressions-and-data/companion-lookup-values": opening_value_and_ordered_lookup_counts,
    "expressions-and-data/fingerprintquery-as-an-opening-value": fingerprintquery_as_opening_value,
    "expressions-and-data/guarded-fingerprint-query-without-a-supplier": guarded_fingerprint_query_without_supplier,
    "questions/android-app-callout-input-appearance-intent-id-bind-type-intent": held_android_app_payload,
}
