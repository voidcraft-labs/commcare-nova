// lib/domain/standardCaseProperties.ts
//
// The CommCare standard case properties — the closed set every case
// carries implicitly (`case_name`, `date_opened`, …) with each stored property
// type. Device XPath can expose a narrower value. The blueprint's declared
// `caseTypes[].properties[]` need not list these; they exist on every
// case regardless of what forms write. A declared entry may remain to
// carry catalog metadata/order, but storage projections always route
// its value to the scalar case column rather than JSONB.
//
// Lives in the domain (not `lib/commcare`) because the EFFECTIVE
// case-type view (`effectiveCaseTypes.ts`) folds these entries into
// the property catalog every authoring surface reads — the builder
// workspace, the SA tools, and the validator all resolve properties
// against one admission set, and that set includes the standard
// properties. `lib/commcare/constants.ts` re-exports the three
// symbols so wire-side consumers keep their import path.
//
// Type assignments describe stored values and server search. Core exposes
// date_opened / last_modified as DateData in its case instance, so portable
// form and detail expressions read calendar dates instead of these instants.
// Other values follow the detail screen + case search contracts:
//
//   - `date_opened` / `last_modified` — datetime
//     timestamps; emitted into `<sort type="...">` blocks as date-
//     comparator targets.
//   - `case_name` / `owner_id` / `external_id` / `status` — plain
//     text identifiers / status
//     enums; the runtime comparator handles them lexicographically.
//
// Source: commcare-hq/corehq/apps/app_manager/detail_screen.py
// CASE_PROPERTY_MAP + modules.py default properties.
//
// Authored as the structural source of truth: the data-type record
// declared first, the runtime `Set` derived from its keys last. The
// `satisfies Record<string, CasePropertyDataType>` shape forces the
// compiler to reject the source if an entry's type falls outside the
// enum — silent fall-through is structurally impossible, no
// `?? "text"` defensive default needed at consumers.

import type { CasePropertyDataType } from "./casePropertyTypes";

/**
 * Stored `data_type` for each standard case property. Device case-instance
 * reads use `isCalendarCaseProperty` to identify narrower calendar values.
 */
export const STANDARD_CASE_LIST_PROPERTY_DATA_TYPES = {
	case_id: "text",
	case_name: "text",
	date_opened: "datetime",
	last_modified: "datetime",
	owner_id: "text",
	external_id: "text",
	status: "text",
} as const satisfies Record<string, CasePropertyDataType>;

/** Friendly labels for the one supported authoring name of each system value. */
export const CANONICAL_STANDARD_CASE_PROPERTY_LABELS = {
	case_id: "Record ID",
	case_name: "Case name",
	date_opened: "Date opened",
	last_modified: "Last modified",
	owner_id: "Owner",
	external_id: "External ID",
	status: "Case status (open or closed)",
} as const satisfies Readonly<Record<string, string>>;

/** Meaning of existing runtime values, shared by author-facing projections.
 * These are lifecycle facts, not a substitute for a durable business event. */
export const STANDARD_CASE_PROPERTY_DESCRIPTIONS = {
	case_id:
		"The record's stable, read-only identity. Use it to reference an existing record, including through a saved relationship. It is not a name or an identifier workers should have to type.",
	case_name: "The record's display name.",
	date_opened:
		"When the record was opened. Ordinary later edits preserve this timestamp. Forms and Results or Details columns read its calendar date, matching the device; the stored value retains its time. An event whose time of day must be visible needs its own saved datetime value.",
	last_modified:
		"The latest case modification timestamp, not the time it reached the server. Forms and Results or Details columns read its calendar date, matching the device. Later edits replace it; an approval or other business event that must retain its time of day or survive edits needs its own saved datetime value.",
	owner_id:
		"The worker or case-sharing group that owns the record; a place can supply that group. Ownership and record relationships determine which workers sync the record. This is not its creator or latest editor, nor permission to access a Nova Project.",
	external_id: "An external identifier for the record, when one is assigned.",
	status:
		"The CommCare case lifecycle: open or closed. Closing normally removes a record from the worker's synced set at the next sync, but related open records can retain it as a dependency. Closure does not delete server history. Use a separate property such as current_status for business stages; close only when the worker no longer needs ordinary follow-up.",
} as const satisfies Record<
	keyof typeof STANDARD_CASE_LIST_PROPERTY_DATA_TYPES,
	string
>;

export function standardCasePropertyDisplayLabel(name: string): string {
	return Object.hasOwn(CANONICAL_STANDARD_CASE_PROPERTY_LABELS, name)
		? CANONICAL_STANDARD_CASE_PROPERTY_LABELS[
				name as keyof typeof CANONICAL_STANDARD_CASE_PROPERTY_LABELS
			]
		: name;
}

/** Closed key set of `STANDARD_CASE_LIST_PROPERTY_DATA_TYPES` —
 *  the canonical type a property name passes through after a
 *  `STANDARD_CASE_LIST_PROPERTIES.has(name)` narrowing. Consumers
 *  who want to walk the table use this union to type the lookup. */
export type StandardCaseListProperty =
	keyof typeof STANDARD_CASE_LIST_PROPERTY_DATA_TYPES;

/** Type-narrowing predicate against `STANDARD_CASE_LIST_PROPERTIES`.
 *  Returns `true` when `name` is one of the standard set, narrowing
 *  to `StandardCaseListProperty` so callers can index
 *  `STANDARD_CASE_LIST_PROPERTY_DATA_TYPES[name]` without the `??`
 *  defensive default.
 */
export function isStandardCaseListProperty(
	name: string,
): name is StandardCaseListProperty {
	return Object.hasOwn(STANDARD_CASE_LIST_PROPERTY_DATA_TYPES, name);
}

/**
 * Case properties that are always available in case list columns
 * without needing to be explicitly created by forms.
 *
 * Derived from the keys of `STANDARD_CASE_LIST_PROPERTY_DATA_TYPES`
 * — single source of truth for the standard set; adding an entry to
 * the data-type table cascades to this set automatically. Element
 * type is `StandardCaseListProperty` (the closed key union of the
 * data-type table) so iterators land on a key the type system
 * recognizes — no defensive narrowing needed at consumer sites that
 * walk the set and index back into the table.
 */
export const STANDARD_CASE_LIST_PROPERTIES: ReadonlySet<StandardCaseListProperty> =
	new Set(
		Object.keys(
			STANDARD_CASE_LIST_PROPERTY_DATA_TYPES,
		) as StandardCaseListProperty[],
	);

/**
 * Case metadata the device keeps as attributes of the case node rather than
 * as child elements. A property name that a runtime reads by NAME alone, the
 * way a bare search prompt key is read, cannot reach one of these: the wire
 * spells them differently from every other property. Authoring surfaces
 * consult this set to withhold shapes that depend on a direct name match.
 */
export const CASE_NODE_ATTRIBUTE_PROPERTIES: ReadonlySet<string> = new Set([
	"case_id",
	"case_type",
	"owner_id",
	"status",
]);

/** Core's Case.getCategory and getState consult a second property when
 * the first is absent. A child path never uses this fallback. */
export const RESTORED_CASE_ATTRIBUTE_FALLBACKS = {
	category: "patient_type",
	state: "current_status",
} as const;

export function hasRestoredCaseFallback(
	name: string,
): name is keyof typeof RESTORED_CASE_ATTRIBUTE_FALLBACKS {
	return Object.hasOwn(RESTORED_CASE_ATTRIBUTE_FALLBACKS, name);
}

/**
 * The standard case list properties no property column of CommCare HQ can
 * show: `case_id`. HQ reads a property column's `field` through its
 * `CASE_PROPERTY_MAP` (`detail_screen.py::PropertyXpathGenerator.xpath`),
 * which reads `status` and `owner_id` as the case's attributes and has no
 * entry for `case_id`, so a `case_id` field reads a child element no case
 * holds, and its Case List page refuses `@` in a property column
 * (`helpers/validators.py::ModuleDetailValidatorMixin._validate_detail_screen_field`).
 * Every column over one is an expression column on HQ's wire,
 * `field: "@case_id"` with `useXpathExpression: true`; a column over
 * `status` or `owner_id` is the property column HQ's Case List page stores.
 * Read by the case list order plan and
 * `lib/commcare/suite/case-list/orderPlanOptions.ts::columnStoredAsExpression`.
 */
export const EXPRESSION_ONLY_COLUMN_PROPERTIES: ReadonlySet<StandardCaseListProperty> =
	new Set(["case_id" as StandardCaseListProperty]);

/**
 * Standard case values backed by first-class case-row columns rather than the
 * authored JSON property document. These values survive a case-type change as
 * row metadata and must never enter a JSON-property conversion/parking plan.
 * `case_type` remains outside `STANDARD_CASE_LIST_PROPERTY_DATA_TYPES`, but
 * shares the same scalar storage contract. Record identity is a read-only
 * standard property; neither value is an ordinary write destination.
 */
export const CASE_SCALAR_PROPERTY_NAMES: ReadonlySet<string> = new Set([
	"case_id",
	"case_type",
	...STANDARD_CASE_LIST_PROPERTIES,
	"location_id",
]);

/**
 * Standard scalar properties a form's case operations may save a question's
 * answer to.
 *
 * These are authored with their stable Nova names even though none of them
 * belongs in the custom JSON property document. Lowering and persistence route
 * each one through its dedicated case-action / row-scalar path.
 *
 * `location_id` is the case's own location as CommCare HQ keeps it: a case
 * block's `location_id` key becomes the case's location column there rather
 * than a property (`update_strategy.py::SqlCaseUpdateStrategy._apply_update_action`),
 * and its restore writes it back as the case's `location_id` element when it
 * holds text (`V2CaseXMLGenerator.add_custom_properties`), so a device reads
 * it as a property of that name either side of a sync. It is opaque text, not
 * one of the Project's places, and grants no access. It is no standard list
 * property every case carries: a case type holds it where the app saves or
 * declares it, and HQ's case search, which indexes no location
 * (`corehq/pillows/case_search.py::_get_case_properties`), never reads it
 * (`isDeviceOnlyCaseProperty`).
 */
export const WRITABLE_STANDARD_CASE_PROPERTIES: ReadonlySet<string> = new Set([
	"case_name",
	"external_id",
	"location_id",
]);

/**
 * Case values a device holds that CommCare HQ's case search does not:
 * `location_id`, which HQ keeps as the case's own column and its search index
 * leaves out (it indexes `case_json` and `INDEXED_METADATA_BY_KEY`, which names
 * no location). The type checker refuses a read of one in a slot HQ's search
 * evaluates, so a search never answers on a value the server can't see.
 */
export const DEVICE_ONLY_CASE_PROPERTIES: ReadonlySet<string> = new Set([
	"location_id",
]);

/** The case's own location (`WRITABLE_STANDARD_CASE_PROPERTIES`), a text
 *  column whatever writes or declares it. */
export const CASE_LOCATION_PROPERTY = "location_id";

export function isDeviceOnlyCaseProperty(name: string): boolean {
	return DEVICE_ONLY_CASE_PROPERTIES.has(name);
}

/**
 * Platform-owned or runtime-divergent names a question's answer may never be
 * saved to through a form's "Saves to".
 *
 * This is domain admission policy, not a compatibility alias table. The set is
 * deliberately exact: custom properties remain open-ended, while every
 * standard/system spelling except the members of
 * `WRITABLE_STANDARD_CASE_PROPERTIES` is rejected before wire or storage
 * projection. Retired spellings such as `name` are included so a
 * validation-bypassing historical document still fails closed.
 *
 * `hq_user_id` is no member: it is an ordinary property a form may save on
 * any case but the worker's record, whose copy of it CommCare HQ's user-case
 * sync owns (`usercase.ts::USERCASE_BUILT_IN_KEYS`). HQ's server also copies
 * the value it saves into the case's external id
 * (`update_strategy.py::SqlCaseUpdateStrategy._apply_update_action`), which
 * the case store does at the same write while a device, which keeps it as a
 * property alone (`CaseXmlParser.updateCase`), shows the copy only after its
 * next sync.
 */
export const FORBIDDEN_CASE_WRITE_PROPERTIES: ReadonlySet<string> = new Set([
	"actions",
	"case_id",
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
	"name",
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
]);

export const CASE_OPENED_DAY_PROPERTY = "date_opened";
/** A saved case change's name leaf changes HQ's name and Core's custom name property. */
export const CASE_DEVICE_NAME_PROPERTY = "name";

/** Core keeps these update leaves. HQ takes the actual case id, modification
 * date and worker from the block header. */
export function isDeviceOnlySavedCaseUpdateProperty(property: string): boolean {
	return (
		property === "case_id" ||
		property === "date_modified" ||
		property === "user_id"
	);
}

/** These leaves are ordinary HQ properties beside the header fields.
 * Core exposes the status child separately from the status attribute and
 * uses the transaction's built-in last_modified for the datetime child. */
export function isSavedCasePropertySharingMetadata(property: string): boolean {
	return property === "status" || property === "last_modified";
}

/** An imported leaf that cannot type the standard property read under its
 * name. HQ parses each opening date independently. The other leaves share
 * a name with a separate case attribute or transaction value. */
export function isSavedCaseMetadataWrite(write: {
	readonly property: string;
	readonly reservedName?: true | "lookup";
}): boolean {
	if (write.reservedName === "lookup")
		return write.property === CASE_OPENED_DAY_PROPERTY;
	return (
		write.reservedName === true &&
		(write.property === CASE_OPENED_DAY_PROPERTY ||
			write.property === "case_id" ||
			isSavedCasePropertySharingMetadata(write.property))
	);
}

/**
 * A saved form's update block can carry ordinary properties with names
 * reserved by Case Management. HQ stores these keys in case_json. Core
 * stores them as custom leaves, with userid also supplying the device owner.
 * The case header, lifecycle and relationship nodes keep their own values.
 */
export function isSavedFormCustomCaseProperty(property: string): boolean {
	return (
		FORBIDDEN_CASE_WRITE_PROPERTIES.has(property) &&
		(!CASE_SCALAR_PROPERTY_NAMES.has(property) ||
			isSavedCasePropertySharingMetadata(property)) &&
		property !== CASE_DEVICE_NAME_PROPERTY &&
		!isDeviceOnlySavedCaseUpdateProperty(property)
	);
}

/**
 * A name the gate reserves for an operation's write that a Save to Case
 * block still saves as its leaf is written: every one but the change's own
 * facets (`case_type`, `case_name`, `owner_id`). CommCare HQ keeps it as a
 * property of that name or takes the value from the block's header, and Core
 * keeps the leaf (`proof/editors/test_save_to_case_type_expression.py::
 * test_saved_case_keys_can_hold_properties_beside_case_metadata`).
 */
export function isSavedFormReservedCaseUpdateProperty(
	property: string,
): boolean {
	return (
		FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES.has(property) &&
		(isDeviceOnlySavedCaseUpdateProperty(property) ||
			isSavedFormCustomCaseProperty(property))
	);
}

/**
 * A name a case change saves only where a Save to Case block of an app
 * brought in from CommCare HQ already saves it, on a write the reading marks
 * (`CaseOperationWrite.reservedName`): the reserved names a Save to Case
 * block keeps as leaves (`isSavedFormReservedCaseUpdateProperty`) and the
 * `name` leaf (`CASE_DEVICE_NAME_PROPERTY`). No editor can add the mark, so
 * an author's write to one is refused whether or not the app was ever
 * published (`heldOnlyCaseWriteNameSentence` says why).
 */
export function isHeldOnlyCaseWriteName(property: string): boolean {
	return (
		property === CASE_DEVICE_NAME_PROPERTY ||
		isSavedFormReservedCaseUpdateProperty(property)
	);
}

/** The part of a case's own information each name CommCare's runtimes
 *  disagree about stands for. */
const DIVERGENT_NAME_WORDS: Readonly<Record<string, string>> = {
	case_id: "ID",
	date_modified: "last change",
	user_id: "worker",
	last_modified: "last change",
};

/**
 * Why an author can't save a property of a held-only name
 * (`isHeldOnlyCaseWriteName`), by what each CommCare platform does with it:
 *
 * - `name`: CommCare HQ's server saves the leaf as the case's name
 *   (`update_strategy.py::SqlCaseUpdateStrategy._apply_update_action`), which
 *   the change sets itself;
 * - `case_id`, `date_modified`, `user_id` and `last_modified`: Core keeps the
 *   leaf as a property (`CaseXmlParser.updateCase`) or, for `last_modified`,
 *   reads the transaction's own time in its place, while HQ's server drops
 *   the first two (`casexml/apps/case/const.py::RESTRICTED_PROPERTIES`), takes
 *   the worker from the block's header and keeps `last_modified` as written,
 *   so the device and the server keep different values;
 * - `userid`: Core also takes it as the case's owner, which HQ's server does
 *   not;
 * - every other one: HQ's build refuses it in Case Management
 *   (`app_manager/helpers/validators.py::IndexedFormBaseValidator.
 *   check_case_properties`, `case-reserved-words.json`), and Nova keeps it
 *   for the case's own information.
 *
 * The device-and-server facts are the native exhibit's
 * (`proof/editors/test_save_to_case_type_expression.py::
 * test_saved_case_keys_can_hold_properties_beside_case_metadata`).
 */
export function heldOnlyCaseWriteNameSentence(property: string): string {
	const onlyHeld =
		"Nova saves it only where an app brought in from CommCare HQ already does";
	if (property === CASE_DEVICE_NAME_PROPERTY)
		return `CommCare HQ saves "name" as the case's name, which this change sets itself, so ${onlyHeld}. You can set the case's name on this change, or choose another name for a property of your own.`;
	const word = DIVERGENT_NAME_WORDS[property];
	if (word !== undefined)
		return `CommCare keeps "${property}" for the case's own ${word}. Saved as a property, the device and CommCare HQ's server would keep different values for it, so ${onlyHeld}. You can choose another name for this property.`;
	if (property === "userid")
		return `CommCare keeps "userid" for the case's own information. Saved as a property, the device would also take it as the case's owner and CommCare HQ's server would not, so ${onlyHeld}. You can choose another name for this property.`;
	return `CommCare HQ keeps "${property}" for the case's own information and won't save a property by that name in its case management, so ${onlyHeld}. You can choose another name for this property.`;
}

/**
 * Case changes can set the recorded opening day explicitly. It remains
 * separate from an ordinary question's property assignment and from a date
 * and time. CommCare's local case database reads the update as a day.
 */
export function isWritableStandardCaseOperationProperty(
	property: string,
): boolean {
	return (
		property === CASE_OPENED_DAY_PROPERTY ||
		property === CASE_DEVICE_NAME_PROPERTY ||
		isWritableStandardCaseProperty(property)
	);
}

/** The case change's own Name has a dedicated write. */
export const FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES: ReadonlySet<string> =
	new Set([
		...[...FORBIDDEN_CASE_WRITE_PROPERTIES].filter(
			(property) =>
				property !== CASE_OPENED_DAY_PROPERTY &&
				property !== CASE_DEVICE_NAME_PROPERTY,
		),
		"case_name",
	]);

/**
 * The name and the owner of a case above the operation's own, which a write
 * through `via` saves: an operation renames and gives an owner to its own
 * case through its facets, and to the case its links reach through a write
 * of `case_name` or `owner_id`. CommCare HQ's build writes such a key into
 * the reached case's block, mapping `name` to its `case_name`
 * (`xform.py::XFormCaseBlock.add_case_updates`), where Core sets the case's
 * name and owner (`CaseXmlParser.updateCase`) and HQ's server its name and
 * known `owner_id` (`update_strategy.py::_apply_update_action`).
 */
export const CASE_FACETS_THROUGH_INDEX: ReadonlySet<string> = new Set([
	"case_name",
	"owner_id",
]);

/** Whether a write saves the name or the owner of a case above its
 *  operation's own (`CASE_FACETS_THROUGH_INDEX`). */
export function isFacetWriteThroughIndex(write: {
	readonly property: string;
	readonly via?: readonly unknown[];
}): boolean {
	return (
		write.via !== undefined && CASE_FACETS_THROUGH_INDEX.has(write.property)
	);
}

/** Whether an operation's write of `property` is refused as one of its own
 *  facets: always, but for the name and owner of a case above it. */
export function isReservedCaseOperationWrite(write: {
	readonly property: string;
	readonly via?: readonly unknown[];
}): boolean {
	return (
		FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES.has(write.property) &&
		!isFacetWriteThroughIndex(write)
	);
}

export type WritableStandardCaseProperty =
	| "case_name"
	| "external_id"
	| "location_id";

export function isWritableStandardCaseProperty(
	property: string,
): property is WritableStandardCaseProperty {
	return WRITABLE_STANDARD_CASE_PROPERTIES.has(property);
}

/** How a person reads each writable standard value: "the case's name". */
export const WRITABLE_STANDARD_CASE_PROPERTY_WORDS: Readonly<
	Record<WritableStandardCaseProperty, string>
> = {
	case_name: "name",
	external_id: "external id",
	location_id: "location ID",
};

/** Core exposes these stored instants as calendar-only DateData in casedb. */
export function isCalendarCaseProperty(name: string): boolean {
	return name === "date_opened" || name === "last_modified";
}

/**
 * The case properties CommCare's search answers with its system datetime
 * query, whatever the operator: `date_opened`, `closed_on` and
 * `last_modified` are the `is_datetime` entries of
 * `corehq/apps/case_search/const.py::INDEXED_METADATA_BY_KEY`, which
 * `corehq/apps/case_search/xpath_functions/comparison.py::property_comparison_query`
 * hands to `_create_system_datetime_query`, and that query raises on `''`
 * or on a value that is not a date or a date and time.
 */
export const SYSTEM_DATETIME_CASE_PROPERTIES: ReadonlySet<string> = new Set([
	"date_opened",
	"closed_on",
	"last_modified",
]);

/**
 * Case metadata only CommCare's server search reads: HQ indexes `closed_on`
 * as a system date and time (`corehq/apps/case_search/const.py::INDEXED_METADATA_BY_KEY`),
 * but no device holds it. Core's casedb sets `status`, `date_opened` and
 * `last_modified` and no closed date
 * (`org/commcare/cases/instance/CaseChildElement.java::buildAndCacheInternalTree`),
 * and HQ's search results carry none either
 * (`casexml/apps/case/xml/generator.py::CaseDBXMLGenerator.add_base_properties`).
 * So it is no entry of the effective catalog every surface reads: the type
 * checker resolves it only in a slot whose targets exclude the suite and the
 * form (`expression/typeChecker.ts`, `closed-on-not-on-device`).
 */
export const SEARCH_ONLY_CASE_PROPERTY_DATA_TYPES = {
	closed_on: "datetime",
} as const satisfies Record<string, CasePropertyDataType>;

export type SearchOnlyCaseProperty =
	keyof typeof SEARCH_ONLY_CASE_PROPERTY_DATA_TYPES;

export const SEARCH_ONLY_CASE_PROPERTY_LABELS = {
	closed_on: "Date closed",
} as const satisfies Record<SearchOnlyCaseProperty, string>;

export const SEARCH_ONLY_CASE_PROPERTY_DESCRIPTIONS = {
	closed_on:
		"When the case was closed. Only CommCare's server search knows it. Case status shows whether a case is closed.",
} as const satisfies Record<SearchOnlyCaseProperty, string>;

export function isSearchOnlyCaseProperty(
	name: string,
): name is SearchOnlyCaseProperty {
	return Object.hasOwn(SEARCH_ONLY_CASE_PROPERTY_DATA_TYPES, name);
}
