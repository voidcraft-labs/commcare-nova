/**
 * The validity gate — zero-tolerance commit and boundary evaluation.
 *
 * Pure functions over the validator's structured output. Nothing here
 * renders prose: callers own presentation (the SA tool layer humanizes via
 * the existing message vocabulary; the UI renders inline). The gate's job is
 * the decision:
 *
 *   - `classifyError(code)` — which of the five validity classes a code
 *     belongs to, typed-total over `ValidationErrorCode` so a new code
 *     without a class fails compile.
 *   - `evaluateCommit({ nextDoc, lookupContext })` — the absolute per-commit gate:
 *     a commit is accepted iff the complete candidate has no shape,
 *     soundness, or completeness finding.
 *   - `evaluateScopedCommit(...)` — the same classes over a dependency
 *     footprint, used only to preserve validity from a prior valid snapshot.
 *   - `evaluateBoundary(doc, manifest, lookupContext)` — the zero-tolerance full run for
 *     transaction boundaries (export / upload / build completion),
 *     including the asset-context media rules.
 */

import type { MediaAssetRecord } from "@/lib/db/mediaAssets";
import type {
	LookupReferenceExtractorRegistry,
	LookupValidationContext,
} from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import type { ValidationError, ValidationErrorCode } from "./errors";
import type { ValidationScope } from "./index";
import {
	findingsOfRun,
	findingsOfRunWithMedia,
	type RunValidationOptions,
	runValidation,
	type StructuralValidation,
	structuralValidation,
	structuralValidationSteps,
} from "./runner";

// ── Classification ─────────────────────────────────────────────────

/**
 * The five validity classes (spec: Definitions → Five validity classes):
 *
 *   - `shape` — states the Zod schemas / per-kind reducers already make
 *     unrepresentable; the rule survives as a backstop for values that
 *     reach a doc through a lenient path. Gates like soundness (it can
 *     never fire post-parse, so the arm is defensive).
 *   - `soundness` — a wrong thing EXISTS (bad XPath, dangling reference,
 *     duplicate id, type error, cycle, reserved name, contradictory
 *     config). Rejected on every commit, every phase.
 *   - `completeness` — construction not FINISHED (empty form, missing
 *     case-list columns, missing Connect block). Gated like soundness:
 *     every committed candidate must contain none. Atomic creation is what
 *     lets an entity land together with everything that makes it complete.
 *   - `environment` — the app is fine; something OUTSIDE it is not.
 *     Boundary-only, reached by either of two routes, and the second is
 *     easy to miss:
 *       1. The fact is external and the commit path cannot see it —
 *          media-asset state against Postgres/GCS rows, whose rules are
 *          manifest-gated and no commit passes a manifest.
 *       2. The fact is plainly visible but the RULE binds only some
 *          export targets, so it cannot gate a commit without
 *          restricting documents that are legal everywhere else.
 *     A tag CommCare HQ's fixture workbook cannot name is the second
 *     kind: the same tag ships in a `.ccz` without complaint, because a
 *     CCZ addresses its fixtures by element name. Totality is per
 *     target, so the boundary is the only place that knows enough to
 *     refuse.
 *   - `oracle` — wire-oracle codes (`XFORM_*` / `SUITE_*` / `HQJSON_*` /
 *     `BINDING_RESOLUTION_*` / `MEDIA_SUITE_*` + the media-suite resource
 *     family). Generator-bug tripwires; never produced by `runValidation`,
 *     never an authoring state the gate weighs.
 */
export type ValidityClass =
	| "shape"
	| "soundness"
	| "completeness"
	| "environment"
	| "oracle";

/**
 * The classification table, typed-total over `ValidationErrorCode` — a new
 * code added to `errors.ts` without a row here is a COMPILE error, forcing
 * a classification decision at the moment the code is born.
 *
 * Classifications were audited per rule implementation (not per name);
 * the judgment calls, recorded:
 *
 *   - The completeness rows are the unfinished-content findings
 *     (NO_MODULES, EMPTY_FORM, MISSING_CASE_LIST_COLUMNS,
 *     CASE_CREATE_NAME_MISSING,
 *     the Connect
 *     participation floor + per-block sub-config family).
 *     NO_FORMS_OR_CASE_LIST reads "unfinished"
 *     too but stays soundness — module creation is expected to land
 *     with its forms, so a formless module is a broken commit, not
 *     work in progress.
 *   - `shape` rows are the rules whose own doc-comments declare them
 *     backstops for schema-unrepresentable states, verified against the
 *     domain schemas: `required`/`calculate`/`validate` are absent from
 *     the kinds the rules flag, `postSubmit` is a Zod enum, select
 *     `options` carries `.min(1)`, and a granular `removeOption` that
 *     empties it reaches `SELECT_NO_OPTIONS` at the gate.
 *   - MEDIA_EXPORT_TOO_LARGE is `environment`: it is a function of the
 *     referenced assets' external byte sizes/status, fires only from the
 *     media-validation boundary entry point, and can never gate a commit.
 *     That is route 1 above.
 *   - LOOKUP_TAG_RESERVED_BY_HQ is `environment` by route 2, which is a
 *     different call from the one above rather than another instance of
 *     it. The `types` collision is Project data Nova can read whenever it
 *     likes, so nothing HIDES it from a commit. It is boundary-only because
 *     it is true of exactly two export modes: making it soundness
 *     would forbid a tag that works in every CCZ, letting one target's
 *     spreadsheet format narrow Nova's own vocabulary. Same reasoning for
 *     LOOKUP_HQ_PUSH_TOO_LARGE, whose budget is CommCare HQ's and nobody
 *     else's.
 */
export const VALIDITY_CLASS_BY_CODE = {
	// ── App-level ────────────────────────────────────────────────────
	MENU_FORM_SOURCE_INVALID: "soundness",
	ANDROID_APP_ANSWER_INVALID: "soundness",
	ENTRY_POINT_INVALID: "soundness",
	CASE_LIST_ICON_ACTION_INVALID: "soundness",
	FORM_BEHAVIOR_TEXT_INVALID: "soundness",
	SUITE_ENDPOINT_INVALID: "oracle",
	EMPTY_APP_NAME: "soundness",
	APP_TEXT_UNREPRESENTABLE: "soundness",
	NO_MODULES: "completeness",
	PLATFORM_FEATURE_UNAVAILABLE: "soundness",
	BLUEPRINT_TOPOLOGY_INVALID: "soundness",
	BLUEPRINT_ENTITY_UUID_DUPLICATE: "soundness",
	MUTATION_IDENTITY_COLLISION: "soundness",
	MUTATION_SEQUENCE_ANCHOR_INVALID: "soundness",
	MUTATION_TARGET_INVALID: "soundness",
	MUTATION_CASE_PROPERTY_RENAME_INVALID: "soundness",
	MUTATION_WIRE_CANONICALITY_INVALID: "soundness",
	// The catalog and inline lists use the same stored-answer grammar.
	CASE_PROPERTY_OPTION_VALUE_INVALID: "soundness",
	// A saved value of a catalog with two equal choices can't say which.
	CASE_PROPERTY_OPTION_VALUE_DUPLICATE: "soundness",
	AUTOMATION_INVALID: "soundness",
	TRANSLATION_UNIT_UNKNOWN: "soundness",
	TRANSLATION_VALUE_KIND_MISMATCH: "soundness",
	TRANSLATION_REQUIRED_CONTENT_BLANK: "soundness",
	TRANSLATION_PROTECTED_CONTENT_CHANGED: "soundness",
	APP_STRING_VALUE_UNREPRESENTABLE: "soundness",
	// Who runs the app. Every one is soundness: an illegal or duplicated
	// slug is an identity CommCare refuses, a duplicated role or persona
	// name is indistinguishable in every picker, a dangling role or
	// property reference is a value with nowhere to go, and a value outside
	// a property's choice list is rejected when the worker is created.
	USER_PROPERTY_SLUG_INVALID: "soundness",
	USER_PROPERTY_SLUG_DUPLICATE: "soundness",
	USER_PROPERTY_CHOICES_DUPLICATE: "soundness",
	USER_TYPE_NAME_DUPLICATE: "soundness",
	PERSONA_NAME_DUPLICATE: "soundness",
	PERSONA_USER_TYPE_UNKNOWN: "soundness",
	USER_DATA_UNKNOWN_PROPERTY: "soundness",
	USER_DATA_INVALID_CHOICE: "soundness",
	USER_PROPERTY_REFERENCE_UNKNOWN: "soundness",
	ORGANIZATION_LEVEL_CODE_DUPLICATE: "soundness",
	ORGANIZATION_LEVEL_NAME_DUPLICATE: "soundness",
	ORGANIZATION_LEVEL_PARENT_UNKNOWN: "soundness",
	ORGANIZATION_LEVEL_CYCLE: "soundness",
	ORGANIZATION_LEVEL_REFERENCE_UNKNOWN: "soundness",
	ORGANIZATION_LEVEL_CAP_NOT_BELOW: "soundness",
	ORGANIZATION_LEVEL_SCOPE_GAP: "soundness",
	ORGANIZATION_LEVEL_SCOPE_NOT_ANCESTOR: "soundness",
	ORGANIZATION_REVERSE_OWNER_DESTINATION_LIMIT: "soundness",
	LOCATION_PROPERTY_SLUG_INVALID: "soundness",
	LOCATION_PROPERTY_SLUG_DUPLICATE: "soundness",
	LOCATION_PROPERTY_LEVEL_UNKNOWN: "soundness",
	LOCATION_PROPERTY_REQUIRED_CAPACITY: "soundness",
	PERSONA_LOCATION_PRIMARY_REPEATED: "soundness",
	// ── Module-level ─────────────────────────────────────────────────
	CASE_RELATION_INVALID: "soundness",
	NO_CASE_TYPE: "soundness",
	CASE_PARENT_SELECTION_INVALID: "soundness",
	CASE_PARENT_SELECTION_CONFLICT: "soundness",
	CASE_LIST_MENU_ITEM_NO_CASE_TYPE: "soundness",
	NO_FORMS_OR_CASE_LIST: "soundness",
	NESTED_MENU_NEW_CASE_TAKES_ROOT_CASE: "soundness",
	INVALID_CASE_TYPE_FORMAT: "soundness",
	CASE_TYPE_TOO_LONG: "soundness",
	MISSING_CASE_LIST_COLUMNS: "completeness",
	MODULE_DISPLAY_CONDITION_CASE_DATA_UNAVAILABLE: "soundness",
	MENU_BADGE_EXPRESSION: "soundness",
	MODULE_DISPLAY_CONDITION_TYPE_ERROR: "soundness",
	FORM_DISPLAY_CONDITION_CASE_DATA_UNAVAILABLE: "soundness",
	FORM_DISPLAY_CONDITION_TYPE_ERROR: "soundness",
	DISPLAY_CONDITION_SEARCH_INPUT_UNAVAILABLE: "soundness",
	DISPLAY_CONDITION_NOT_ON_DEVICE: "soundness",
	DISPLAY_CONDITION_USE_HIDDEN_FROM_MENU: "shape",
	HIDDEN_MENU_NOT_A_DESTINATION: "soundness",
	FORMS_IN_MENU_ABOVE_NOT_A_DESTINATION: "soundness",
	FORMS_IN_MENU_ABOVE_WITH_SEARCH: "soundness",
	// ── Case-list-config rules ───────────────────────────────────────
	CASE_LIST_COLUMN_UNKNOWN_FIELD: "soundness",
	CASE_LIST_COLUMN_RELATION_INVALID: "soundness",
	CASE_LIST_COLUMN_KIND_PROPERTY_TYPE_MISMATCH: "soundness",
	CASE_LIST_FILTER_TYPE_ERROR: "soundness",
	// A field move that would change which Details tab shows it is refused
	// before validation, so the author regroups the field explicitly.
	CASE_DETAIL_TAB_MOVE_NEEDS_GROUP: "soundness",
	CASE_DETAIL_TAB_CONDITION_INVALID: "soundness",
	CASE_DETAIL_TAB_ROWS_INVALID: "soundness",
	CASE_DETAIL_TABS_INVALID: "soundness",
	CASE_LIST_LOAD_BEHAVIOR_INVALID: "soundness",
	CASE_LIST_DEVICE_LOOKUP_INVALID: "soundness",
	CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR: "soundness",
	CASE_LIST_MAPPING_CONDITION: "soundness",
	CASE_LIST_CALCULATED_SORT_TYPE_ERROR: "soundness",
	CASE_LIST_DISTANCE_NEEDS_LOCATION: "soundness",
	// A map layer and the location it draws on are authored together; a
	// layer without its location, or two of one kind, is no map a worker sees.
	CASE_MAP_SOURCE_INVALID: "soundness",
	CASE_LIST_SEARCH_INPUT_UNKNOWN_PROPERTY: "soundness",
	CASE_LIST_SEARCH_INPUT_DEVICE_ONLY_PROPERTY: "soundness",
	CASE_LIST_SEARCH_INPUT_MODE_PROPERTY_TYPE_MISMATCH: "soundness",
	CASE_LIST_SEARCH_INPUT_TYPE_PROPERTY_TYPE_MISMATCH: "soundness",
	CASE_LIST_SEARCH_INPUT_DEFAULT_TYPE_ERROR: "soundness",
	CASE_LIST_SEARCH_INPUT_DEFAULT_CASE_DATA_UNAVAILABLE: "soundness",
	CASE_LIST_SEARCH_INPUT_PREDICATE_TYPE_ERROR: "soundness",
	CASE_LIST_SEARCH_INPUT_REQUIRED_CONDITION_TYPE_ERROR: "soundness",
	CASE_LIST_SEARCH_INPUT_REQUIRED_CONDITION_CASE_DATA_UNAVAILABLE: "soundness",
	CASE_LIST_SEARCH_INPUT_VALIDATION_RULE_TYPE_ERROR: "soundness",
	CASE_LIST_SEARCH_INPUT_VALIDATION_RULE_CASE_DATA_UNAVAILABLE: "soundness",
	CASE_LIST_SEARCH_INPUT_HIDDEN_VALUE_TYPE_ERROR: "soundness",
	CASE_LIST_SEARCH_INPUT_HIDDEN_VALUE_CASE_DATA_UNAVAILABLE: "soundness",
	CASE_LIST_SEARCH_INPUT_OPTIONS_FILTER_SCOPE: "soundness",
	CASE_LIST_SEARCH_INPUT_OPTIONS_FILTER_TYPE_ERROR: "soundness",
	CASE_LIST_SEARCH_INPUT_OPTIONS_FILTER_NOT_ON_DEVICE: "soundness",
	CASE_LIST_DUPLICATE_SEARCH_INPUT_NAME: "soundness",
	CASE_SEARCH_GROUP_FIELD_NAME_COLLISION: "soundness",
	CASE_LIST_SEARCH_INPUT_NAME_IS_DEFAULT_FILTER: "soundness",
	CASE_SEARCH_FILTER_INVALID: "soundness",
	CASE_LIST_SEARCH_INPUT_NAME_RESERVED: "soundness",
	PROJECT_SEARCH_REQUEST: "soundness",
	CASE_LIST_BARE_SEARCH_INPUT_REF: "soundness",
	CASE_LIST_DUPLICATE_SORT_PRIORITY: "soundness",
	CASE_LIST_IMAGE_MAP_DUPLICATE_VALUE: "soundness",
	CASE_LIST_ID_MAPPING_KEY_CHARACTERS: "soundness",
	CASE_LIST_DATE_PATTERN_APOSTROPHE: "soundness",
	CASE_LIST_SORT_PROPERTY_AMBIGUOUS: "soundness",
	CASE_TILE_HIDDEN_CALCULATED_SORT: "soundness",
	CASE_LIST_COLUMN_NOT_ON_LIST_INVALID: "soundness",
	CASE_LIST_SORT_LABEL_NOT_SHOWN: "soundness",
	CASE_LIST_MATCH_MODE_TOKENIZES_WHITESPACE: "soundness",
	CASE_LIST_ANCESTOR_EXISTS_NESTS_CROSS_DIRECTION_WALK: "soundness",
	CASE_LIST_SIMPLE_INPUT_VIA_INCOMPATIBLE_MODE: "soundness",
	CASE_LIST_MULTI_SELECT_INPUT_NEEDS_DIRECT_MATCH: "soundness",
	CASE_LIST_SEARCH_FOR_BLANK_NEEDS_OWN_PROPERTY: "soundness",
	CASE_LIST_SEARCH_ADDRESS_FIELD: "soundness",
	CASE_LIST_HIDDEN_SEARCH_FIELD_REFUSED: "soundness",
	CASE_LIST_SEARCH_CHECK_MESSAGE_REFUSED: "soundness",
	CASE_LIST_SEARCH_TITLE_BLANK_BESIDE_FIRST: "soundness",
	CASE_LIST_MATCH_MODE_NOT_ON_DEVICE: "soundness",
	CASE_LIST_DATE_ADD_NOT_ON_DEVICE: "soundness",
	CASE_LIST_EXPRESSION_NOT_ON_DEVICE: "soundness",
	CASE_LIST_STRICT_NULL_NOT_PORTABLE: "soundness",
	CASE_LIST_CSQL_NOT_REPRESENTABLE: "soundness",
	CASE_LIST_CLOSED_ON_NOT_ON_DEVICE: "soundness",
	MULTI_SELECT_PERSISTENT_TILE: "soundness",
	MULTI_SELECT_NO_BATCH_CONSUMER: "soundness",
	MULTI_SELECT_LARGE_BATCH_REQUIRES_FLAT_CLOSE: "soundness",
	MULTI_SELECT_SEARCH_ON_CLEAR: "soundness",
	// Tile geometry and coverage are soundness: a cell off the grid, two
	// cells on one square, or a shown field with nowhere to sit each
	// produce a layout the running app draws differently from the one the
	// author arranged.
	CASE_DETAIL_TILE_LAYOUT_INVALID: "soundness",
	CASE_FORM_CONTEXT_INVALID: "soundness",
	CASE_LIST_TILE_CELL_OUT_OF_GRID: "soundness",
	CASE_LIST_TILE_CELLS_OVERLAP: "soundness",
	CASE_LIST_TILE_COLUMN_NOT_PLACED: "soundness",
	CASE_LIST_NAMED_TILE_SLOT_INVALID: "soundness",
	CASE_LIST_TILE_GROUP_HEADER_ROWS_OUT_OF_RANGE: "soundness",
	CASE_LIST_TILE_GROUP_CELL_STRADDLES_HEADER: "soundness",
	CASE_LIST_TILE_GROUP_HEADER_EMPTY: "soundness",
	FIELD_KIND_PROPERTY_TYPE_MISMATCH: "soundness",
	FIELD_KIND_WRITERS_DISAGREE: "soundness",
	// A form that fills a question from the property would stop on the value.
	HIDDEN_VALUE_WRITER_TYPE_MISMATCH: "soundness",
	// Web Apps can't open a form whose choice question starts on a value it
	// doesn't offer (`Selection.attachChoice`).
	SELECT_PRELOAD_WRITE_NOT_AN_OPTION: "soundness",
	SELECT_DEFAULT_VALUES_UNBOUNDED: "soundness",
	WHOLE_NUMBER_STARTS_ON_DECIMAL: "soundness",
	// ── Case-search-config rules ─────────────────────────────────────
	CASE_SEARCH_BUTTON_DISPLAY_CONDITION_TYPE_ERROR: "soundness",
	CASE_SEARCH_BUTTON_DISPLAY_CONDITION_CASE_DATA_UNAVAILABLE: "soundness",
	CASE_SEARCH_BUTTON_DISPLAY_CONDITION_NOT_ON_THE_LIST: "soundness",
	CASE_SEARCH_EXCLUDED_OWNER_IDS_CASE_DATA_UNAVAILABLE: "soundness",
	CASE_SEARCH_EXCLUDED_OWNER_IDS_TYPE_ERROR: "soundness",
	CASE_SEARCH_RELATED_CALCULATION_UNREPRESENTABLE: "soundness",
	CASE_SEARCH_CONFIG_REQUIRES_CASE_TYPE: "soundness",
	FORMS_READ_SEARCH_REQUIRES_CASE_FIRST_MODULE: "soundness",
	FORMS_READ_SEARCH_NO_BUTTON_DISPLAY_CONDITION: "soundness",
	FORMS_READ_SEARCH_UNIQUE_INSTANCE: "soundness",
	FORMS_READ_SEARCH_WITH_LIST_FIRST: "soundness",
	CASE_LIST_ACTION_CONDITION_INVALID: "soundness",
	CASE_LIST_REGISTRATION_REQUIRES_FORMS_READ_SEARCH: "soundness",
	CASE_LIST_REGISTRATION_NOT_REGISTRATION: "soundness",
	CASE_LIST_REGISTRATION_REQUIRES_CREATED_RESULT: "soundness",
	CASE_LIST_REGISTRATION_MULTIPLE_RETURN: "soundness",
	CASE_LIST_REGISTRATION_HAS_NAVIGATION: "soundness",
	CASE_LIST_REGISTRATION_FORM_NOT_IN_MODULE: "soundness",
	CASE_LIST_REGISTRATION_FORM_NOT_FOUND: "soundness",
	CASE_LIST_REGISTRATION_HOST_NOT_CASE_FIRST: "soundness",
	CASE_LIST_REGISTRATION_HOST_SHOWS_FORMS_ABOVE: "soundness",
	CASE_LIST_REGISTRATION_ADVANCED_MENU: "soundness",
	// ── Form-level ───────────────────────────────────────────────────
	EMPTY_FORM: "completeness",
	// A section is a page. A half-sectioned form, a section inside a field,
	// and an add-entries repeat inside a section or a group shown on one
	// screen each make the running app draw the form differently from what
	// the author arranged, so all four gate commits.
	FORM_SECTION_NOT_TOP_LEVEL: "soundness",
	FORM_SECTIONS_INCOMPLETE: "soundness",
	FORM_SECTION_USER_REPEAT: "soundness",
	QUESTION_DISPLAY_COMBINATION_INVALID: "soundness",
	FIELD_LIST_USER_REPEAT: "soundness",
	// A form's own case is one operation, first, on exactly the forms that
	// have one; its effects stand apart from every other operation's.
	CASE_OWN_OPERATION: "soundness",
	CASE_WRITE_DUPLICATE_PROPERTY: "soundness",
	// A save to the case above, or of changed answers only, that the wire
	// would build empty, write always, or not hold at all.
	CASE_WRITE_VIA_INVALID: "soundness",
	CASE_WRITE_ONLY_IF_CHANGED_INVALID: "soundness",
	CASE_CREATE_NAME_MISSING: "completeness",
	CAPTURE_CASE_WRITE_STANDARD_PROPERTY: "soundness",
	FORM_TOO_MANY_ATTACHMENTS: "soundness",
	OPEN_CONDITION_WRONG_TYPE: "soundness",
	CLOSE_CONDITION_WRONG_TYPE: "soundness",
	CLOSE_FORM_NO_CASE_TYPE: "soundness",
	INVALID_POST_SUBMIT: "shape",
	POST_SUBMIT_NOT_OFFERED: "soundness",
	// A form with destinations goes where they and its otherwise say; a
	// `postSubmit` beside them would be a second, unread answer.
	POST_SUBMIT_BESIDE_FORM_LINKS: "soundness",
	FORM_LINK_EMPTY: "shape",
	FORM_LINK_TARGET_NOT_FOUND: "soundness",
	FORM_LINK_TARGET_CASE_LIST_REGISTRATION_FORM: "soundness",
	// A link CommCare HQ's form settings page would not keep: a submenu it
	// does not list from here, or carried values on a menu.
	FORM_LINK_TARGET_NOT_OFFERED: "soundness",
	FORM_LINK_TARGET_SHARES_FIRST_MENU_CASE: "soundness",
	FORM_LINK_MENU_DATUMS: "soundness",
	FORM_LINK_SELF_REFERENCE: "soundness",
	FORM_OTHERWISE_NOT_OFFERED: "soundness",
	FORM_OTHERWISE_UNREACHABLE: "soundness",
	FORM_LINK_DATUMS_INCOMPLETE: "soundness",
	FORM_ENTRY_SETUP: "soundness",
	// A worker-record or automatic-selection list on a menu something keeps
	// basic (`rules/module.ts::listEntryNeedsAdvancedMenu`).
	MENU_LIST_ENTRY_NEEDS_ADVANCED: "soundness",
	FORM_LINK_DATUM_UNUSED: "soundness",
	FORM_LINK_DATUM_TARGET_COLLISION: "soundness",
	// A link hands its target a new case that no session value carries
	// (`rules/advancedModule.ts`).
	FORM_LINK_NEEDS_NEW_CASE_DATUM: "soundness",
	FORM_LINK_SEARCH_CASE_UNREPRESENTABLE: "soundness",
	FORM_LINK_SELECTION_CARDINALITY: "soundness",
	FORM_LINK_SELECTION_CASE_TYPE_CHANGED: "soundness",
	MULTI_SELECT_SHARED_CASE_EXPRESSION: "soundness",
	MULTI_SELECT_APP_OPERATION_CASE_READ: "soundness",
	MULTI_SELECT_AUTHORED_KEY_CREATE: "soundness",
	MULTI_SELECT_SESSION_OPERATION_LINK: "soundness",
	MULTI_SELECT_OPERATION_ORDER: "soundness",
	CONNECT_FORWARDED_ANCESTOR_ID: "soundness",
	CONNECT_MODE_MISMATCH: "soundness",
	CONNECT_ID_INVALID_FORMAT: "soundness",
	CONNECT_ID_TOO_LONG: "soundness",
	// Connect turns away the visit in a form that also completes a task.
	CONNECT_DELIVER_FORM_HOLDS_TASK: "soundness",
	CONNECT_DUPLICATE_DELIVERY: "soundness",
	CONNECT_REPEATED_ASSESSMENT: "soundness",
	CONNECT_REPEATED_LEARNING_MODULE: "soundness",
	// HQ's build reads a form's name or a Connect block's text as an instance
	// read, and stops the build or adds a source no formula reads. It binds
	// every target: HQ builds every form it is sent, and a `.ccz` is made only
	// for a project space the app is published to.
	FORM_TEXT_READ_AS_INSTANCE: "soundness",
	// Core can't load a form that reads a session datum its entry lacks.
	SESSION_DATUM_NOT_SUPPLIED: "soundness",
	// Core reads `results:inline` from the inline query's frame step
	// (`CommCareSession.java::setQueryDatum`); an entry with no such step has
	// no source for it, and the form cannot open.
	SEARCH_RESULTS_NOT_SUPPLIED: "soundness",
	// HQ's search returns open cases of the searched type in relevance order
	// (`CaseSearchQueryBuilder._get_initial_search_es`, `::_apply_sort`): a
	// read of another type matches nothing, and a read by position changes
	// from one search to the next and from Preview.
	SEARCH_RESULTS_READ_INVALID: "soundness",
	// An app with no organization pushes no places, so a read of places
	// could only name places made in HQ, which Preview cannot show.
	LOCATIONS_READ_NEEDS_ORGANIZATION: "soundness",
	// A read of an ancestor walks one index by name; where the app links a
	// type to its catalog parent under several names and no one of them is
	// on every case it links, or the one its child links use (the name a
	// parent selection lists a case under) is not, the read is blank for some
	// cases or reads another case than the one chosen
	// (`advancedModule.ts::ancestorWalk`).
	FORM_CASE_READ_ACROSS_SEVERAL_LINKS: "soundness",
	// HQ's form builder can't open, or closes the case on, a form whose
	// Save to Case block writes one of these property names.
	CASE_PROPERTY_NAME_FORM_BUILDER_CANNOT_KEEP: "soundness",
	CASE_HASHTAG_ON_CREATE_FORM: "soundness",
	USERCASE_WRITE_UNDECLARED_PROPERTY: "soundness",
	USERCASE_WRITE_MANAGED_PROPERTY: "soundness",
	FIELD_SUBMISSION_PLACEMENT: "soundness",
	DUPLICATE_FIELD_ID: "soundness",
	// A root field and a Connect block of one form would be two elements of
	// one name in the form's data root.
	CASE_OPERATION_DUPLICATE_UUID: "soundness",
	CASE_OPERATION_OWNER_CONDITION_INVALID: "soundness",
	CASE_OPERATION_CLOSE_CONDITION_INVALID: "soundness",
	CASE_OPERATION_CLOSE_ACTION_REQUIRED: "soundness",
	CASE_OPERATION_TYPE_CALCULATION_MISMATCH: "soundness",
	CASE_OPERATION_TYPE_CHOICE_INVALID: "soundness",
	CASE_CHANGE_POSITION_INVALID: "soundness",
	CASE_OPERATION_INVALID_ID: "soundness",
	CASE_OPERATION_DUPLICATE_ID: "soundness",
	CASE_OPERATION_INVALID_FACETS: "soundness",
	CASE_OPERATION_UNKNOWN_CASE_TYPE: "soundness",
	CASE_OPERATION_INVALID_CASE_TYPE: "soundness",
	CASE_OPERATION_RESERVED_CASE_TYPE: "soundness",
	CASE_OPERATION_UNKNOWN_PROPERTY: "soundness",
	CASE_OPERATION_RESERVED_PROPERTY: "soundness",
	CASE_OPERATION_EXPRESSION_TYPE: "soundness",
	CASE_OPERATION_TARGET_INVALID: "soundness",
	CASE_OPERATION_TARGET_TYPE_MISMATCH: "soundness",
	CASE_OPERATION_CLOSES_OWN_CASE: "soundness",
	CASE_OPERATION_REFERENCE_ORDER: "soundness",
	CASE_OPERATION_EXECUTION_ORDER: "soundness",
	CASE_OPERATION_REPEAT_INVALID: "soundness",
	CASE_OPERATION_REPEAT_CORRELATION: "soundness",
	CASE_OPERATION_AMBIGUOUS_REFERENCE: "soundness",
	CASE_OPERATION_SESSION_UNAVAILABLE: "soundness",
	CASE_OPERATION_LINK_INVALID: "soundness",
	CASE_OPERATION_RETYPE_UNSAFE: "soundness",
	// A published app keeps a case change at a held place, which this
	// document would move without stating it, share with another change,
	// or name an authored node over.
	HELD_PLACEMENT_INEXPRESSIBLE: "soundness",
	CASE_PLACEMENT_KIND: "soundness",
	CASE_PLACEMENT_SHARED: "soundness",
	HELD_BLOCK_PATH_TAKEN: "soundness",
	// ── Field-level ──────────────────────────────────────────────────
	SELECT_DEFAULT_NOT_AN_OPTION: "soundness",
	// Web Apps clears a starting file and Android stops the form on it.
	CAPTURE_DEFAULT_NOT_BLANK: "soundness",
	SELECT_NO_OPTIONS: "shape",
	// Empty answers, whitespace-separated tokens and accidental HQ instance
	// references cannot be stored as an individual choice.
	SELECT_OPTION_VALUE_INVALID: "soundness",
	// HQ's form builder refuses two choices of one question with one value.
	SELECT_OPTION_VALUE_DUPLICATE: "soundness",
	// A written choice with no label in any language and no media: HQ's form
	// builder drops its itext on save and HQ's next build refuses the form,
	// and an option with no `<label>` is one CommCare refuses to parse.
	FORM_MEDIA_LANGUAGE: "soundness",
	MENU_MEDIA_LANGUAGE: "soundness",
	SELECT_OPTION_LABEL_EMPTY: "soundness",
	HIDDEN_ANSWER_CALCULATION: "soundness",
	HIDDEN_BOOLEAN_STARTING_ANSWER: "soundness",
	REQUIRED_ON_HIDDEN: "shape",
	CALCULATE_ON_VISIBLE_INPUT: "shape",
	INVALID_FIELD_ID: "soundness",
	SUBMITTED_ANSWER_NAMESPACE: "soundness",
	// Workers read a group named case around a saved change as a second case change.
	SUBMITTED_CASE_CHANGE_WRAPPER: "soundness",
	VALIDATION_ON_NON_INPUT_KIND: "shape",
	REPEAT_COUNT_TYPE: "soundness",
	EMPTY_REPEAT_COUNT: "soundness",
	EMPTY_IDS_QUERY: "soundness",
	// A held model iteration over a repeat whose rows it can no longer set
	// right when the form opens.
	QUERY_REPEAT_TIMING_MOVE: "soundness",
	QUERY_REPEAT_MODEL_ITERATION_SHAPE: "soundness",
	LOOKUP_SELECT_FILTER_TERM_NOT_ALLOWED: "soundness",
	LOOKUP_SELECT_FILTER_FIELD_NOT_EARLIER: "soundness",
	LOOKUP_SELECT_FILTER_FIELD_REPEAT_SCOPE: "soundness",
	QUERY_CHOICE_BINDING_INVALID: "soundness",
	CASE_SELECT_SOURCE_INVALID: "soundness",
	CASE_SELECT_FILTER_INVALID: "soundness",
	CASE_SELECT_FILTER_NOT_ON_DEVICE: "soundness",
	LOOKUP_SELECT_FILTER_TYPE_ERROR: "soundness",
	LOOKUP_SELECT_FILTER_NOT_ON_DEVICE: "soundness",
	// ── XForm parse-time oracle ──────────────────────────────────────
	XFORM_PARSE_ERROR: "oracle",
	XFORM_NO_INSTANCE: "oracle",
	XFORM_UNREAD_INSTANCE: "oracle",
	XFORM_BIND_NO_NODESET: "oracle",
	XFORM_NON_PATH_NODESET: "oracle",
	XFORM_DANGLING_BIND: "oracle",
	XFORM_DANGLING_REF: "oracle",
	XFORM_INVALID_BIND_EXPRESSION: "oracle",
	XFORM_CONTROL_NO_REF: "oracle",
	XFORM_NON_PATH_CONTROL_REF: "oracle",
	XFORM_SELECT_NO_ITEMS: "oracle",
	XFORM_SELECT_ITEMS_AND_ITEMSET: "oracle",
	XFORM_ITEMSET_INVALID: "oracle",
	SUITE_FIXTURE_INVALID: "oracle",
	XFORM_ITEM_INCOMPLETE: "oracle",
	XFORM_SETVALUE_NO_TARGET: "oracle",
	XFORM_INVALID_SETVALUE: "oracle",
	XFORM_INVALID_ACTION_EVENT: "oracle",
	XFORM_INVALID_OUTPUT: "oracle",
	XFORM_REPEAT_BINDS_ROOT: "oracle",
	XFORM_REPEAT_MEMBER_SCOPE: "oracle",
	XFORM_DUPLICATE_TEMPLATE: "oracle",
	XFORM_MISSING_ITEXT: "oracle",
	XFORM_DUPLICATE_ITEXT: "oracle",
	XFORM_TEXT_NO_ID: "oracle",
	XFORM_TEXT_BAD_CHILD: "oracle",
	XFORM_TRANSLATION_NONE: "oracle",
	XFORM_TRANSLATION_NO_LANG: "oracle",
	XFORM_TRANSLATION_DUPLICATE_LANG: "oracle",
	XFORM_TRANSLATION_NO_DEFAULT: "oracle",
	XFORM_TRANSLATION_MULTIPLE_DEFAULT: "oracle",
	XFORM_TRANSLATION_INCOMPLETE: "oracle",
	XFORM_DANGLING_MEDIA_REF: "oracle",
	// ── suite.xml oracle ─────────────────────────────────────────────
	SUITE_PARSE_ERROR: "oracle",
	SUITE_NO_SUITE_ELEMENT: "oracle",
	SUITE_DATUM_NO_VALUE: "oracle",
	SUITE_DATUM_NO_NODESET: "oracle",
	SUITE_DATUM_NON_PATH_VALUE: "oracle",
	SUITE_DATUM_NON_PATH_NODESET: "oracle",
	SUITE_DATA_NO_REF: "oracle",
	SUITE_DATA_NON_PATH_REF: "oracle",
	SUITE_DETAIL_NO_TITLE: "oracle",
	SUITE_FIELD_NO_HEADER: "oracle",
	SUITE_FIELD_NO_TEMPLATE: "oracle",
	SUITE_FIELD_STYLE_INVALID: "oracle",
	SUITE_DETAIL_GROUP_INVALID: "oracle",
	SUITE_DETAIL_TEXT_INVALID: "oracle",
	SUITE_ENTRY_NO_DISPLAY: "oracle",
	SUITE_INVALID_XPATH: "oracle",
	SUITE_NON_PATH_XPATH: "oracle",
	SUITE_QUERY_NO_URL: "oracle",
	SUITE_QUERY_NO_STORAGE_INSTANCE: "oracle",
	SUITE_STACK_QUERY_INVALID: "oracle",
	SUITE_REMOTE_REQUEST_NO_POST: "oracle",
	SUITE_POST_NO_URL: "oracle",
	SUITE_PROMPT_NO_KEY: "oracle",
	SUITE_PROMPT_DUPLICATE_KEY: "oracle",
	SUITE_STACK_BAD_OP: "oracle",
	SUITE_VERSION_NOT_INTEGER: "oracle",
	SUITE_MENU_COMMAND_UNRESOLVED: "oracle",
	SUITE_MENU_ROOT_UNRESOLVED: "oracle",
	SUITE_DETAIL_SELECT_UNRESOLVED: "oracle",
	SUITE_DETAIL_CONFIRM_UNRESOLVED: "oracle",
	SUITE_MISSING_INSTANCE: "oracle",
	SUITE_UNREAD_INSTANCE: "oracle",
	SUITE_DUPLICATE_INSTANCE: "oracle",
	SUITE_MISSING_LOCALE: "oracle",
	SUITE_DUPLICATE_COMMAND: "oracle",
	SUITE_DUPLICATE_DETAIL: "oracle",
	SUITE_SORT_BAD_ORDER: "oracle",
	SUITE_SORT_BAD_DIRECTION: "oracle",
	SUITE_SORT_BAD_TYPE: "oracle",
	SUITE_SORT_BAD_BLANKS: "oracle",
	SUITE_DANGLING_MEDIA_REF: "oracle",
	// ── HQ import JSON oracle ────────────────────────────────────────
	HQJSON_BAD_DOC_TYPE: "oracle",
	HQJSON_BAD_MODULE_DOC_TYPE: "oracle",
	HQJSON_BAD_ROOT_MODULE_ID: "oracle",
	HQJSON_BAD_PARENT_SELECT_MODULE_ID: "oracle",
	HQJSON_BAD_FORM_DOC_TYPE: "oracle",
	HQJSON_BAD_CONDITION_TYPE: "oracle",
	HQJSON_BAD_CONDITION_OPERATOR: "oracle",
	HQJSON_BAD_FORM_REQUIRES: "oracle",
	HQJSON_BAD_POST_FORM_WORKFLOW: "oracle",
	HQJSON_BAD_POST_FORM_WORKFLOW_FALLBACK: "oracle",
	HQJSON_BAD_FORM_LINK: "oracle",
	HQJSON_BAD_CASE_LIST_FORM: "oracle",
	HQJSON_BAD_UPDATE_MODE: "oracle",
	HQJSON_BAD_SUBCASE_RELATIONSHIP: "oracle",
	HQJSON_BAD_AUTO_SELECT_MODE: "oracle",
	HQJSON_BAD_DETAIL_DISPLAY: "oracle",
	HQJSON_BAD_TYPE: "oracle",
	HQJSON_BAD_SORT_ELEMENT: "oracle",
	HQJSON_BAD_DETAIL_FIELD: "oracle",
	HQJSON_BAD_SEARCH_LABEL: "oracle",
	HQJSON_UNWRITTEN_KEY: "oracle",
	HQJSON_BAD_DETAIL_FORMAT: "oracle",
	HQJSON_EMPTY_SHORT_DETAIL: "oracle",
	HQJSON_BAD_SEARCH_BUTTON_LABEL: "oracle",
	HQJSON_BAD_SEARCH_ITEMSET: "oracle",
	HQJSON_OPEN_CASE_EXTERNAL_ID: "oracle",
	HQJSON_UPDATE_WITHOUT_CASE: "oracle",
	HQJSON_BAD_NAV_MEDIA_VALUE: "oracle",
	// ── Binding-resolution oracle ────────────────────────────────────
	BINDING_RESOLUTION_INSTANCE_UNDECLARED: "oracle",
	BINDING_RESOLUTION_SESSION_DATUM_UNDECLARED: "oracle",
	BINDING_RESOLUTION_SESSION_CONTEXT_UNKNOWN: "oracle",
	BINDING_RESOLUTION_MEDIA_REF_UNDECLARED: "oracle",
	// ── media_suite.xml oracle ───────────────────────────────────────
	MEDIA_SUITE_PARSE_ERROR: "oracle",
	MEDIA_SUITE_NO_SUITE_ELEMENT: "oracle",
	MEDIA_SUITE_VERSION_NOT_INTEGER: "oracle",
	MEDIA_RESOURCE_NO_ID: "oracle",
	MEDIA_RESOURCE_VERSION_NOT_INTEGER: "oracle",
	MEDIA_RESOURCE_NO_LOCATION: "oracle",
	MEDIA_LOCATION_NO_AUTHORITY: "oracle",
	MEDIA_LOCATION_NO_PATH: "oracle",
	MEDIA_LOCATION_UNKNOWN_AUTHORITY: "oracle",
	MEDIA_RESOURCE_DUPLICATE_ID: "oracle",
	MEDIA_LOCATION_PATH_NOT_BUNDLED: "oracle",
	MEDIA_INSTALL_PATH_MISMATCH: "oracle",
	// ── Media asset-context rules + export-budget guard ──────────────
	MEDIA_ASSET_NOT_FOUND: "environment",
	MEDIA_ASSET_NOT_READY: "environment",
	MEDIA_KIND_MISMATCH: "environment",
	MEDIA_FORMAT_NOT_PLAYED: "environment",
	MEDIA_EXPORT_TOO_LARGE: "environment",
	// Lookup references are authored structural identities. Missing validation
	// context is therefore a whole-candidate soundness failure.
	LOOKUP_CONTEXT_UNAVAILABLE: "soundness",
	LOOKUP_TABLE_NOT_AVAILABLE: "soundness",
	LOOKUP_TAG_RESERVED_BY_RUNTIME: "soundness",
	LOOKUP_PATH_NAME_UNAVAILABLE: "soundness",
	LOOKUP_COLUMN_NOT_AVAILABLE: "soundness",
	LOOKUP_COLUMN_TYPE_MISMATCH: "soundness",
	LOCATION_OWNER_EXPORT_NOT_ACTIVE: "soundness",
	/* Row-dependent boundary findings: like MEDIA_EXPORT_TOO_LARGE they are
	 * functions of external Project data, so they never gate a commit. */
	LOOKUP_CHOICE_FILTER_INVALID_PATH: "environment",
	LOOKUP_CHOICE_INDEX_UNOBSERVED: "environment",
	LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED: "environment",
	LOOKUP_WORKER_SOURCE_UNAVAILABLE: "environment",
	LOOKUP_CELL_TEXT_UNREPRESENTABLE: "environment",
	LOOKUP_CELL_TEXT_CHANGED_BY_HQ: "environment",
	LOOKUP_SELECT_SOURCE_VALUE_BLANK: "environment",
	LOOKUP_SELECT_SOURCE_VALUE_WHITESPACE: "environment",
	LOOKUP_SEARCH_ANDROID_DUPLICATE: "environment",
	LOOKUP_SEARCH_ADDRESS_POSITION: "environment",
	LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE: "environment",
	LOOKUP_SELECT_SOURCE_LABEL_BLANK: "environment",
	LOOKUP_QUESTION_READ_UNEDITABLE: "soundness",
	LOOKUP_SELECT_SOURCE_AMBIGUOUS: "environment",
	LOOKUP_SELECT_SOURCE_EMPTY: "environment",
	LOOKUP_FIXTURE_EXPORT_TOO_LARGE: "environment",
	LOOKUP_HQ_PUSH_TOO_LARGE: "environment",
	// HQ regeneration cannot preserve these proven nested selection shapes.
	// Local package export remains supported; this is target-specific.
	HQ_NESTED_SELECTION_UNREPRESENTABLE: "environment",
	LOOKUP_TAG_RESERVED_BY_HQ: "environment",
	// ── XPath deep validation ────────────────────────────────────────
	XPATH_CARRIER_CONTEXT_UNAVAILABLE: "soundness",
	XPATH_FUNCTION_CONTEXT_UNAVAILABLE: "soundness",
	// Core orders by number and a time of day is NaN: never true.
	XPATH_TIME_ORDERING: "soundness",
	// A date against a date and time, a date and time ordered against
	// something that isn't one, and a yes/no compared with an answer.
	XPATH_INCOMPATIBLE_VALUES: "soundness",
	// A read of every entry of a repeat where one value is needed: Core's
	// `XPathNodeset.unpack` stops the form on more than one node.
	XPATH_MANY_VALUES: "soundness",
	INVALID_REF: "soundness",
	INVALID_CASE_REF: "soundness",
	INVALID_SEARCH_REF: "soundness",
	PROSE_EDITOR_ROUND_TRIP_LOSS: "soundness",
	CYCLE: "soundness",
	TYPE_ERROR: "soundness",
} as const satisfies Readonly<Record<ValidationErrorCode, ValidityClass>>;

export type UserFacingValidationCode = {
	[Code in ValidationErrorCode]: (typeof VALIDITY_CLASS_BY_CODE)[Code] extends "oracle"
		? never
		: Code;
}[ValidationErrorCode];

/** Classify a validation code through the typed-total current table. */
export function classifyError(code: ValidationErrorCode): ValidityClass {
	return VALIDITY_CLASS_BY_CODE[code];
}

// ── Commit gate ────────────────────────────────────────────────────

export interface EvaluateCommitArgs {
	readonly nextDoc: BlueprintDoc;
	/** The exact external definition snapshot for this complete candidate. */
	readonly lookupContext: LookupValidationContext;
	/** Explicit synthetic extractor seam for pure tests; production omits it. */
	readonly lookupReferenceExtractors?: LookupReferenceExtractorRegistry;
}

export interface EvaluateScopedCommitArgs extends EvaluateCommitArgs {
	/** The complete dependency footprint the caller proved this edit can alter. */
	readonly scope: ValidationScope;
}

export type CommitVerdict =
	| { readonly ok: true }
	| { readonly ok: false; readonly findings: ValidationError[] };

/**
 * The absolute per-commit gate: accept iff the complete candidate has no shape,
 * soundness, or completeness finding. There is no prior-document comparison,
 * scope narrowing, or allowance for a finding that happened to exist before
 * this commit.
 *
 * Environment rules are manifest-gated and this pure commit gate runs without
 * a manifest; oracle codes are post-expansion wire findings that
 * `runValidation` does not produce.
 */
export function evaluateCommit({
	nextDoc,
	lookupContext,
	lookupReferenceExtractors,
}: EvaluateCommitArgs): CommitVerdict {
	return evaluateCommitValidation({
		nextDoc,
		lookupContext,
		lookupReferenceExtractors,
	});
}

/**
 * Evaluate the app-wide rules plus one explicitly proven entity footprint.
 *
 * This is not a weaker standalone boundary: its caller must know the prior
 * document was valid and prove the mutation leaves every entity outside
 * `scope` unchanged. `runValidation`'s scoped-run equivalence then preserves
 * whole-document validity by induction. Export, server persistence, and any
 * unclassified mutation continue to use `evaluateCommit`.
 */
export function evaluateScopedCommit({
	nextDoc,
	lookupContext,
	lookupReferenceExtractors,
	scope,
}: EvaluateScopedCommitArgs): CommitVerdict {
	return evaluateCommitValidation({
		nextDoc,
		lookupContext,
		lookupReferenceExtractors,
		scope,
	});
}

function evaluateCommitValidation({
	nextDoc,
	lookupContext,
	lookupReferenceExtractors,
	scope,
}: EvaluateCommitArgs & { readonly scope?: ValidationScope }): CommitVerdict {
	const options: RunValidationOptions | undefined =
		lookupReferenceExtractors === undefined && scope === undefined
			? undefined
			: {
					...(lookupReferenceExtractors !== undefined && {
						lookupReferenceExtractors,
					}),
					...(scope !== undefined && { scope }),
				};
	return commitVerdictOfRun(
		structuralValidation(nextDoc, lookupContext, options),
	);
}

/**
 * `evaluateCommit` of a candidate together with its export boundary
 * (`evaluateBoundary` under `manifest`), from one run of the document's
 * rules: the boundary is that run with the manifest's media rules in their
 * place. `boundary` reads it, and a caller that never reads it runs no media
 * rule. The run stops between its parts (`structuralValidationSteps`).
 */
export function* evaluateCommitAndBoundarySteps({
	nextDoc,
	lookupContext,
}: Omit<EvaluateCommitArgs, "lookupReferenceExtractors">): Generator<
	void,
	{
		readonly verdict: CommitVerdict;
		readonly boundary: (
			manifest: ReadonlyMap<string, MediaAssetRecord>,
		) => ValidationError[];
	},
	void
> {
	const run = yield* structuralValidationSteps(nextDoc, lookupContext);
	return {
		verdict: commitVerdictOfRun(run),
		boundary: (manifest) => findingsOfRunWithMedia(run, manifest),
	};
}

/** The commit gate's verdict over one run: every shape, soundness or completeness finding. */
function commitVerdictOfRun(run: StructuralValidation): CommitVerdict {
	const gating = findingsOfRun(run).filter((err) => {
		const cls = classifyError(err.code);
		return cls === "shape" || cls === "soundness" || cls === "completeness";
	});
	return gating.length === 0 ? { ok: true } : { ok: false, findings: gating };
}

// ── Boundary gate ──────────────────────────────────────────────────

/**
 * The zero-tolerance transaction-boundary run: full validation including
 * the asset-context media rules (existence / readiness / kind against the
 * caller-resolved manifest). Returns every finding; a boundary caller
 * treats ANY non-empty result as a rejection — there is no introduced-
 * error allowance at a boundary.
 *
 * The aggregate export-budget guard (`MEDIA_EXPORT_TOO_LARGE`) is NOT run
 * here: it lives with the manifest loader
 * (`lib/export/boundaryValidation.ts::collectExportBoundaryViolations`) because
 * it is a property of the loaded media-asset rows, which this pure function
 * never fetches. The boundary call sites all go through that composer.
 */
export function evaluateBoundary(
	doc: BlueprintDoc,
	manifest: ReadonlyMap<string, MediaAssetRecord>,
	lookupContext: LookupValidationContext,
	lookupReferenceExtractors?: LookupReferenceExtractorRegistry,
): ValidationError[] {
	return runValidation(doc, lookupContext, {
		mediaAssets: manifest,
		...(lookupReferenceExtractors !== undefined && {
			lookupReferenceExtractors,
		}),
	});
}
