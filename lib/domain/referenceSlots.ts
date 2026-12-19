import { androidAppInputMember } from "@/lib/domain/fields/androidApp";
// lib/domain/referenceSlots.ts
//
// The reference-slot registry: one declarative enumeration of every
// blueprint slot that can carry a reference to another part of the
// app. A "reference" here is anything that names an entity, a case
// property, or a case type — an Expression tree, a prose template whose typed atoms name references,
// an entity pointer, an
// entity uuid, or a bare case-type/case-property name.
//
// The registry is shared vocabulary: the validator's per-surface
// unions (`FormLogicSurface` / `ProseSurface` / Connect slots in
// `lib/commcare/validator/index.ts`) are asserted equal to projections
// of this data by `lib/commcare/validator/__tests__/referenceSlotUnions.test.ts`.
// One enumeration, no drift surface.
//
// ## Totality contract
//
// Every key the field / form / module Zod schemas declare is
// classified exactly once — either by a registry entry below or by an
// explicit entry in the matching `NON_REFERENCE_*_PATHS` map. The
// audit test (`__tests__/referenceSlots.test.ts`) walks the real
// schemas and fails on any unclassified key, so adding an
// expression-bearing property without registering it is a failing
// test, not a silent rewriter gap. The same test resolves every
// registry path into the schemas, so a registry entry whose path (or
// kind applicability) doesn't exist is equally a failing test.
//
// ## What is deliberately NOT here
//
//   - Derived case wiring (form actions, Save to Case blocks): never
//     stored on the doc — `lib/commcare` derives it from the form's case
//     operations on demand.
//   - Blueprint-root slots (`appId` / `appName` / `connectRoles` /
//     `logo` / the order arrays / the `caseTypes` catalog): the
//     registry's owning entities are field / form / module. The
//     `caseTypes` catalog is outside this field/form/module registry;
//     its ancestry and property declarations have their own domain consumers.
//   - Media asset slots: they reference stored media by `MediaAssetId`, and
//     `mediaRefs.ts::walkAssetRefs` is the single walk that owns them.
//     They are classified `media` in the non-reference maps so the
//     audit stays total without duplicating that registry.

import { partAnswer, partAnswerBy } from "./answers";
import type { BlueprintDoc } from "./blueprint";
import {
	datumRefKey,
	type Expression,
	type ExpressionSlotRef,
	isExpression,
	type ProseSlotRef,
	type SlotContextRef,
} from "./expression/types";
import type { Field } from "./fields";
import { captureFieldKinds, type FieldKind, type RepeatMode } from "./fields";
import {
	FORM_TYPES,
	type Form,
	type FormBehaviorRole,
	type FormType,
	formBehaviorRoles,
} from "./forms";
import { LABEL_TEXT_SLOTS } from "./labelForms";
import {
	makeTranslationUnitId,
	type TranslationEntry,
	translationSourceFingerprint,
	translationSourceFingerprintsEqual,
} from "./localization";
import {
	type ColumnKind,
	type Module,
	projectSearchOf,
	type SearchInputDef,
} from "./modules";
import type { ProseTemplate } from "./prose";
import { ownRecordValue } from "./records";
import type { Uuid } from "./uuid";

/**
 * How a slot carries its reference — the dispatch key consumers use to
 * pick an extraction/rewrite strategy:
 *
 *   - `expression` — the single typed Expression vocabulary. Stable identities
 *     are walked structurally; authored source is a projection, never storage.
 *   - `prose` — a `ProseTemplate` whose reference atoms carry stable
 *     identity. Hashtag-looking text is ordinary authored text; friendly
 *     `#form/...` and `#<case_type>/...` spellings are projections of the
 *     typed atoms, never reparsed storage.
 *   - `relation-path` — a typed relation path whose declared type hints are
 *     references; property destinations resolve through the actual catalog.
 *   - `datum-ref` — a typed entry-datum identity, never an emitted wire name.
 *   - `options-source` — a whole identity-bearing lookup or case choice source.
 *     Table/column identities belong to the lookup-reference registry; case
 *     types, label properties, and optional predicates are walked by the
 *     ordinary blueprint reference index for form/case dependencies.
 *   - `entity-uuid` — names an entity (module/form/field) by stable
 *     uuid.
 *   - `case-property-ref` — names a case property by bare name; the
 *     owning case type comes from context (the module's `caseType`,
 *     or a relation walk's destination).
 *   - `case-type-ref` — names a case type by bare name.
 *   - `case-tile-grouping` — connection predicates that read names on the
 *     case the tile shows. The allowable case types come from the list.
 */
const REFERENCE_SURFACE_KINDS = [
	"expression",
	"prose",
	"relation-path",
	"datum-ref",
	"options-source",
	"entity-uuid",
	"worker-property-ref",
	"case-property-ref",
	"case-type-ref",
	"case-tile-grouping",
] as const;
export type ReferenceSurfaceKind = (typeof REFERENCE_SURFACE_KINDS)[number];
type FormAndFieldReferenceKind = Exclude<
	ReferenceSurfaceKind,
	"case-tile-grouping"
>;

/**
 * One reference-carrying slot on a `Field`. `path` is the key path
 * into the kind's Zod schema (`.` for object steps, `[]` for array
 * elements); `slot` is the stable surface id the validator's unions
 * and error locations speak (`ids_query`, `option_label`), kept
 * distinct from `path` because nested slots flatten to one id.
 *
 * `appliesTo` lists exactly the kinds whose schema declares the path —
 * audited both directions (a claimed kind whose schema lacks the path
 * fails resolution; an unclaimed kind whose schema has it fails the
 * audit). `repeatModes` narrows applicability within the repeat
 * union's variants and may only be present when `appliesTo` includes
 * `"repeat"`; absent means every variant declares the path.
 */
export interface FieldReferenceSlot {
	readonly entity: "field";
	readonly slot: string;
	readonly path: string;
	readonly kind: FormAndFieldReferenceKind;
	readonly appliesTo: readonly FieldKind[];
	readonly repeatModes?: readonly RepeatMode[];
}

/**
 * One reference-carrying slot on a `Form`. The form schema is one
 * object across all four form types, so applicability is semantic, not
 * structural: `formTypes` lists the types the slot is VALID on per the
 * validator's rules (a `closeCondition` off a registration or a close
 * form is `CLOSE_CONDITION_WRONG_TYPE`), while the path
 * resolves on every form.
 */
export interface FormReferenceSlot {
	readonly entity: "form";
	readonly slot: string;
	readonly path: string;
	readonly kind: FormAndFieldReferenceKind;
	readonly formTypes: readonly FormType[];
}

type SearchInputArmKind = SearchInputDef["kind"];

/**
 * The search input's widget determines which fields it can carry. Hidden
 * inputs have no widget. A visible date range supplied by the Project has
 * no starting value, while ordinary date ranges do.
 */
type SearchInputWidget = "scalar" | "date-range" | "select";

/**
 * One reference-carrying slot on a `Module`. `columnKinds` /
 * `searchInputKinds` / `searchInputWidgets` narrow applicability within the
 * case-list column union and the search-input union — same role `repeatModes`
 * plays on field slots; absent means every arm declares the path.
 */
export interface ModuleReferenceSlot {
	readonly entity: "module";
	readonly slot: string;
	readonly path: string;
	readonly kind: ReferenceSurfaceKind;
	readonly columnKinds?: readonly ColumnKind[];
	readonly searchInputKinds?: readonly SearchInputArmKind[];
	readonly searchInputWidgets?: readonly SearchInputWidget[];
}

export type ReferenceSlot =
	| FieldReferenceSlot
	| FormReferenceSlot
	| ModuleReferenceSlot;

// ── Field-kind applicability groups ───────────────────────────────
//
// Named for the schema base they share, so each slot's `appliesTo`
// reads as a contract, not a list to eyeball. The audit test proves
// each group exact against the per-kind schemas.

/** The kinds with a worker prompt, starting value, validation and help.
 * Labels participate because workers submit their acknowledgment. The
 * schema audit checks each slot's exact set of kinds independently. */
const INPUT_KINDS = [
	"text",
	"int",
	"decimal",
	"date",
	"time",
	"datetime",
	"single_select",
	"multi_select",
	"geopoint",
	"barcode",
	"secret",
	"label",
	...captureFieldKinds,
] as const satisfies readonly FieldKind[];

const SELECT_KINDS = [
	"single_select",
	"multi_select",
] as const satisfies readonly FieldKind[];

/** Every kind whose schema declares `relevant`: input kinds, capture
 *  kinds, display `label`, `hidden`, and the `group` / `repeat`
 *  containers gate visibility with the same slot. A `section` is the one
 *  kind without it: a page has no logic, by schema. */
const RELEVANT_KINDS = [
	"text",
	"int",
	"decimal",
	"date",
	"time",
	"datetime",
	"single_select",
	"multi_select",
	"geopoint",
	"image",
	"audio",
	"video",
	"file",
	"barcode",
	"signature",
	"label",
	"hidden",
	"secret",
	"group",
	"repeat",
	"connect_activity",
] as const satisfies readonly FieldKind[];

/** Every kind with a display label — all but `hidden` (never shown,
 *  nothing to label). Containers carry it optionally; the slot is the
 *  same prose surface either way. */
const LABELED_KINDS = [
	"text",
	"int",
	"decimal",
	"date",
	"time",
	"datetime",
	"single_select",
	"multi_select",
	"geopoint",
	"image",
	"audio",
	"video",
	"file",
	"barcode",
	"signature",
	"label",
	"secret",
	"group",
	"repeat",
	"section",
] as const satisfies readonly FieldKind[];

/** Kinds whose label carries media and the label's other texts
 *  (`labelForms.ts`): every visible question, a display label included. */
const LABEL_TEXT_KINDS = INPUT_KINDS;

// ── Field slots ───────────────────────────────────────────────────

export const FIELD_REFERENCE_SLOTS = [
	{
		entity: "field",
		slot: "android_app_input",
		path: "androidApp.send[].value",
		kind: "expression",
		appliesTo: ["text"],
	},
	{
		entity: "field",
		slot: "android_app_result",
		path: "androidApp.receive[].question",
		kind: "entity-uuid",
		appliesTo: ["text"],
	},
	{
		entity: "field",
		slot: "android_app_question",
		path: "androidApp.question",
		kind: "entity-uuid",
		appliesTo: [
			"text",
			"int",
			"decimal",
			"date",
			"datetime",
			"time",
			"barcode",
			"geopoint",
		],
	},
	{
		entity: "field",
		slot: "case_change_operation",
		path: "operationUuid",
		kind: "entity-uuid",
		appliesTo: ["case_change"],
	},
	// Entry order is observable: consumers that walk a field's slots in
	// registry order (the rename rewriters, the deep validator's scan —
	// whose error order user-facing surfaces preserve) see slots in this
	// sequence, so it stays aligned with the validator's long-standing
	// relevant → validate → calculate → default_value → required walk.
	{
		entity: "field",
		slot: "relevant",
		path: "relevant",
		kind: "expression",
		appliesTo: RELEVANT_KINDS,
	},
	{
		entity: "field",
		slot: "validate",
		path: "validate",
		kind: "expression",
		appliesTo: INPUT_KINDS,
	},
	{
		entity: "field",
		slot: "calculate",
		path: "calculate",
		kind: "expression",
		// Computed values live on hidden fields only — a `calculate` bind
		// makes a control read-only, so visible kinds carry `default_value`
		// (a one-shot seed) instead.
		appliesTo: ["hidden"],
	},
	{
		entity: "field",
		slot: "assessment_user_score",
		path: "activity.score",
		kind: "expression",
		appliesTo: ["connect_activity"],
	},
	{
		entity: "field",
		slot: "deliver_entity_id",
		path: "activity.entityId",
		kind: "expression",
		appliesTo: ["connect_activity"],
	},
	{
		entity: "field",
		slot: "deliver_entity_name",
		path: "activity.entityName",
		kind: "expression",
		appliesTo: ["connect_activity"],
	},
	{
		entity: "field",
		slot: "deliver_work_area_id",
		path: "activity.workAreaId",
		kind: "expression",
		appliesTo: ["connect_activity"],
	},
	{
		entity: "field",
		slot: "default_value",
		path: "default_value",
		kind: "expression",
		appliesTo: [...INPUT_KINDS, "hidden"],
	},
	{
		entity: "field",
		slot: "required",
		path: "required",
		kind: "expression",
		appliesTo: INPUT_KINDS,
	},
	{
		entity: "field",
		slot: "repeat_count",
		path: "repeat_count",
		kind: "expression",
		appliesTo: ["repeat"],
		repeatModes: ["count_bound"],
	},
	{
		entity: "field",
		slot: "ids_query",
		path: "data_source.ids_query",
		kind: "expression",
		appliesTo: ["repeat"],
		repeatModes: ["query_bound"],
	},
	{
		entity: "field",
		slot: "label",
		path: "label",
		kind: "prose",
		appliesTo: LABELED_KINDS,
	},
	...LABEL_TEXT_SLOTS.map(
		(slot) =>
			({
				entity: "field",
				slot,
				path: slot,
				kind: "prose",
				appliesTo: slot === "extended_text" ? LABELED_KINDS : LABEL_TEXT_KINDS,
			}) as const,
	),
	{
		entity: "field",
		slot: "hint",
		path: "hint",
		kind: "prose",
		appliesTo: INPUT_KINDS,
	},
	{
		entity: "field",
		slot: "help",
		path: "help",
		kind: "prose",
		appliesTo: INPUT_KINDS,
	},
	{
		entity: "field",
		slot: "validate_msg",
		path: "validate_msg",
		kind: "prose",
		appliesTo: INPUT_KINDS,
	},
	...(["extended_hint", "extended_help", "extended_validate_msg"] as const).map(
		(slot) =>
			({
				entity: "field",
				slot,
				path: slot,
				kind: "prose",
				appliesTo: INPUT_KINDS,
			}) as const,
	),
	{
		entity: "field",
		slot: "addFirstLabel",
		path: "addFirstLabel",
		kind: "prose",
		appliesTo: ["repeat"],
	},
	{
		entity: "field",
		slot: "addLabel",
		path: "addLabel",
		kind: "prose",
		appliesTo: ["repeat"],
	},
	{
		entity: "field",
		slot: "option_label",
		path: "optionsSource.options[].label",
		kind: "prose",
		appliesTo: SELECT_KINDS,
	},
	{
		entity: "field",
		slot: "option_extended_text",
		path: "optionsSource.options[].extended_text",
		kind: "prose",
		appliesTo: SELECT_KINDS,
	},
	{
		entity: "field",
		slot: "choice_rows",
		path: "optionsSource.rows",
		kind: "expression",
		appliesTo: SELECT_KINDS,
	},
	{
		entity: "field",
		slot: "choice_row_label",
		path: "optionsSource.rowLabel",
		kind: "expression",
		appliesTo: SELECT_KINDS,
	},
	{
		entity: "field",
		slot: "choice_row_value",
		path: "optionsSource.rowValue",
		kind: "expression",
		appliesTo: SELECT_KINDS,
	},
	{
		entity: "field",
		slot: "choice_row_sort",
		path: "optionsSource.rowSort",
		kind: "expression",
		appliesTo: SELECT_KINDS,
	},
	{
		entity: "field",
		slot: "lookup_options_source",
		path: "optionsSource",
		kind: "options-source",
		appliesTo: SELECT_KINDS,
	},
] as const satisfies readonly FieldReferenceSlot[];

// ── Form slots ────────────────────────────────────────────────────

/** Each form behavior's slot-name stem (`Form.<role>`'s carrier and shared
 *  texts, by field and by choice). */
const FORM_BEHAVIOR_SLOT_NAMES = {
	automaticSubmissionText: "automatic_submission_text",
	skipAutomaticSyncText: "skip_automatic_sync_text",
	validateChangedAnswersText: "validate_changed_answers_text",
	activityKeyText: "activity_key_text",
	activityTitleText: "activity_title_text",
	activityWindowText: "activity_window_text",
	savedFormDescriptorText: "saved_form_descriptor_text",
} as const satisfies Record<FormBehaviorRole, string>;

export const FORM_REFERENCE_SLOTS = [
	{
		entity: "form",
		slot: "form_badge",
		path: "badge.expression",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "form_selection_source",
		path: "caseSelections[].source.value",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "form_selection_source",
		path: "shadowOf.selections[].source.value",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "form_entry_value",
		path: "computedDatums[].value",
		kind: "expression",
		formTypes: FORM_TYPES,
	},

	{
		entity: "form",
		slot: "form_display_condition",
		path: "displayCondition",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "form_open_condition",
		path: "openCondition",
		// When a registration creates its case, read once as the form is
		// submitted (`OPEN_CONDITION_WRONG_TYPE` off a registration).
		kind: "expression",
		formTypes: ["registration"],
	},
	{
		entity: "form",
		slot: "form_close_condition",
		path: "closeCondition",
		// When the form closes its own case, read once as the form is
		// submitted (`CLOSE_CONDITION_WRONG_TYPE` off a registration or a
		// close form).
		kind: "expression",
		formTypes: ["registration", "close"],
	},
	// A form behavior names the question or choice text that carries it, by
	// identity (`Form.<role>.carrier` and each `alsoUsedBy[]` alias).
	...formBehaviorRoles.flatMap((role) =>
		(["carrier", "alsoUsedBy[]"] as const).flatMap((member) =>
			(["field", "option"] as const).map((part) => ({
				entity: "form" as const,
				slot: `${FORM_BEHAVIOR_SLOT_NAMES[role]}_${member === "carrier" ? "carrier" : "shared"}_${part}` as const,
				path: `${role}.${member}.${part}`,
				kind: "entity-uuid" as const,
				formTypes: FORM_TYPES,
			})),
		),
	),
	{
		entity: "form",
		slot: "form_link_condition",
		path: "formLinks[].condition",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "form_link_target",
		path: "formLinks[].target",
		kind: "entity-uuid",
		// The whole discriminated target value is the reference: the
		// `form` arm carries `moduleUuid` + `formUuid`, the `module` arm
		// `moduleUuid` alone. Consumers read the arm structurally.
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "form_link_datum_name",
		path: "formLinks[].datums[].name",
		kind: "datum-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "form_link_datum_xpath",
		path: "formLinks[].datums[].xpath",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	// The otherwise link is a link: its target and carried values take the
	// destinations' slots, addressed by its own uuid. It has no condition.
	// These are the registry's only slot ids held at two paths.
	{
		entity: "form",
		slot: "form_link_target",
		path: "otherwise.target",
		kind: "entity-uuid",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "form_link_datum_name",
		path: "otherwise.datums[].name",
		kind: "datum-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "form_link_datum_xpath",
		path: "otherwise.datums[].xpath",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_case_type",
		path: "caseOperations[].caseType",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_retype",
		path: "caseOperations[].retype",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_skipped_retype_guard_type",
		path: "caseOperations[].placement.skippedRetypeGuardType",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_fixed_retype_guard_type",
		path: "caseOperations[].placement.fixedRetypeGuardType",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_fixed_type_guard_type",
		path: "caseOperations[].placement.fixedGuardTypes.type",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_fixed_individual_retype_guard_type",
		path: "caseOperations[].placement.fixedGuardTypes.retype",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_fixed_text_guard_type",
		path: "caseOperations[].placement.fixedGuardTypes.text",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_skipped_individual_type_guard_type",
		path: "caseOperations[].placement.skippedGuardTypes.type",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_skipped_individual_retype_guard_type",
		path: "caseOperations[].placement.skippedGuardTypes.retype",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_skipped_individual_text_guard_type",
		path: "caseOperations[].placement.skippedGuardTypes.text",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_target_op",
		path: "caseOperations[].target.opUuid",
		kind: "entity-uuid",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_target_id_from",
		path: "caseOperations[].target.idFrom",
		kind: "entity-uuid",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_target_expression",
		path: "caseOperations[].target.expr",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_repeat",
		path: "caseOperations[].forEach.repeat",
		kind: "entity-uuid",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_condition",
		path: "caseOperations[].condition",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_close_condition",
		path: "caseOperations[].closeCondition",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_modified_at",
		path: "caseOperations[].modifiedAt",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_modified_by",
		path: "caseOperations[].modifiedBy",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_name",
		path: "caseOperations[].name",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_owner",
		path: "caseOperations[].owner",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_owner_condition",
		path: "caseOperations[].ownerCondition",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_later_owner",
		path: "caseOperations[].ownerAfterCreate.value",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_later_owner_condition",
		path: "caseOperations[].ownerAfterCreate.condition",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_type_condition",
		path: "caseOperations[].typeChoice.condition",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_type_expression",
		path: "caseOperations[].typeExpression",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_retype_expression",
		path: "caseOperations[].retypeExpression",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_guard_type_expression",
		path: "caseOperations[].guardTypeExpressions[].value",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_retype_condition",
		path: "caseOperations[].retypeCondition",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_alternate_type",
		path: "caseOperations[].typeChoice.otherwise",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_rename",
		path: "caseOperations[].rename",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_rename_condition",
		path: "caseOperations[].renameCondition",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_write_property",
		path: "caseOperations[].writes[].property",
		kind: "case-property-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_write_value",
		path: "caseOperations[].writes[].value",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_write_condition",
		path: "caseOperations[].writes[].condition",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_write_via",
		path: "caseOperations[].writes[].via",
		// The index steps a write walks to the case above its operation's,
		// each step the one a `prop` read's `ancestor` arm takes: a
		// `throughCaseType` names a case type, and the walk decides which
		// case type the write's property belongs to.
		kind: "relation-path",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_placement_repeat",
		path: "caseOperations[].placement.repeat",
		// A held Save to Case placement's repeat, the operation's `forEach`
		// repeat by the validator's `scope` rule.
		kind: "entity-uuid",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_placement_parent",
		path: "caseOperations[].placement.parent",
		kind: "entity-uuid",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "own_close_placement_parent",
		path: "ownClosePlacement.parent",
		kind: "entity-uuid",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_placement_external_id_day_field",
		path: "caseOperations[].placement.externalIdCalendarDayField",
		// The published Basic slot keeps the identity of the same direct
		// datetime answer the typed external ID write reads.
		kind: "entity-uuid",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_link_relationship_question",
		path: "caseOperations[].links[].relationshipQuestion",
		kind: "entity-uuid",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_link_target_type",
		path: "caseOperations[].links[].targetType",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_link_lookup_type",
		path: "caseOperations[].links[].nativeIndex.lookupType",
		kind: "case-type-ref",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_link_target_op",
		path: "caseOperations[].links[].target.opUuid",
		kind: "entity-uuid",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_link_target_id_from",
		path: "caseOperations[].links[].target.idFrom",
		kind: "entity-uuid",
		formTypes: FORM_TYPES,
	},
	{
		entity: "form",
		slot: "case_operation_link_target_expression",
		path: "caseOperations[].links[].target.expr",
		kind: "expression",
		formTypes: FORM_TYPES,
	},
] as const satisfies readonly FormReferenceSlot[];

// ── Module slots ──────────────────────────────────────────────────

export const MODULE_REFERENCE_SLOTS = [
	{
		entity: "module",
		slot: "case_tile_group_field",
		path: "caseListConfig.tile.grouping",
		kind: "case-tile-grouping",
	},
	{
		entity: "module",
		slot: "listed_forms_source",
		path: "formsFromMenu.menuUuid",
		kind: "entity-uuid",
	},
	{
		entity: "module",
		slot: "unlisted_source_form",
		path: "formsFromMenu.excludedFormUuids[]",
		kind: "entity-uuid",
	},
	{
		entity: "module",
		slot: "listed_form_link",
		path: "formsFromMenu.entryPoints[].formUuid",
		kind: "entity-uuid",
	},
	{
		entity: "module",
		slot: "case_form_context_menu",
		path: "caseListConfig.contextAboveForm.moduleUuid",
		kind: "entity-uuid",
	},
	{
		entity: "module",
		slot: "case_form_context_line",
		path: "caseListConfig.contextAboveForm.expression",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "module_case_parent",
		path: "parentCaseModuleUuid",
		kind: "entity-uuid",
	},
	{
		entity: "module",
		slot: "advanced_case_link_parent",
		path: "parentCaseLink.parentUuid",
		kind: "entity-uuid",
	},
	{
		entity: "module",
		slot: "module_parent",
		path: "parentModuleUuid",
		kind: "entity-uuid",
	},
	{
		entity: "module",
		slot: "module_case_list_registration_form",
		path: "caseListRegistrationForm.formUuid",
		kind: "entity-uuid",
	},
	{
		entity: "module",
		slot: "case_list_action_condition",
		path: "caseListRegistrationForm.showWhen.condition",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "module_badge",
		path: "badge.expression",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "case_list_action_created_case",
		path: "caseListRegistrationForm.target.operationUuid",
		kind: "entity-uuid",
	},
	{
		entity: "module",
		slot: "case_list_action_chosen_parent",
		path: "caseListRegistrationForm.target.moduleUuid",
		kind: "entity-uuid",
	},
	{
		entity: "module",
		slot: "module_display_condition",
		path: "displayCondition",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "case_type",
		path: "caseType",
		kind: "case-type-ref",
	},
	{
		entity: "module",
		slot: "case_list_icon_action",
		path: "caseListConfig.columns[].entryPointUuid",
		kind: "entity-uuid",
		columnKinds: ["image-map"],
	},
	{
		entity: "module",
		slot: "case_list_column_field",
		path: "caseListConfig.columns[].field",
		kind: "case-property-ref",
		// Every property-rooted column arm; `calculated` has no `field` —
		// its expression is the source.
		columnKinds: [
			"plain",
			"date-count",
			"overdue-marker",
			"map-location",
			"map-layer",
			"worker-distance",
			"formatted-text",
			"date",
			"phone",
			"id-mapping",
			"image-map",
			"interval",
			"link",
		],
	},
	{
		entity: "module",
		slot: "case_list_column_worker_information",
		path: "caseListConfig.columns[].workerPropertyUuid",
		kind: "worker-property-ref",
		columnKinds: [
			"plain",
			"date-count",
			"overdue-marker",
			"map-location",
			"map-layer",
			"worker-distance",
			"formatted-text",
			"date",
			"phone",
			"id-mapping",
			"image-map",
			"interval",
			"link",
		],
	},
	{
		entity: "module",
		slot: "case_list_column_via",
		path: "caseListConfig.columns[].via",
		// The index steps a property column walks to the case whose property
		// it shows, each the step a `prop` read's `ancestor` arm takes: a
		// `throughCaseType` names a case type, and the walk decides which
		// case type the column's `field` belongs to.
		kind: "relation-path",
		columnKinds: [
			"plain",
			"date-count",
			"overdue-marker",
			"map-location",
			"map-layer",
			"worker-distance",
			"formatted-text",
			"date",
			"phone",
			"id-mapping",
			"image-map",
			"interval",
			"link",
		],
	},
	{
		entity: "module",
		slot: "case_detail_tab_child_type",
		path: "caseListConfig.detailTabs[].rowSource.caseType",
		kind: "case-type-ref",
	},
	{
		entity: "module",
		slot: "case_detail_tab_search_child_type",
		path: "caseListConfig.detailTabs[].rowSource.includeChildrenOfType",
		kind: "case-type-ref",
	},
	{
		entity: "module",
		slot: "case_detail_tab_filter",
		path: "caseListConfig.detailTabs[].rowSource.condition",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "case_detail_tab_rows",
		path: "caseListConfig.detailTabs[].rowSource.rows",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "case_detail_tab_condition",
		path: "caseListConfig.detailTabs[].displayCondition",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "case_list_column_expression",
		path: "caseListConfig.columns[].expression",
		kind: "expression",
		columnKinds: ["calculated"],
	},
	{
		entity: "module",
		slot: "case_list_column_expression",
		path: "caseListConfig.columns[].searchResultCalculation.expression",
		kind: "expression",
		columnKinds: ["calculated"],
	},
	{
		entity: "module",
		slot: "case_list_result_detail_input",
		path: "caseListConfig.columns[].searchResultDetail.inputUuid",
		kind: "entity-uuid",
	},
	{
		entity: "module",
		slot: "case_list_mapping_condition",
		path: "caseListConfig.columns[].mapping[].when",
		kind: "expression",
		columnKinds: ["id-mapping", "image-map"],
	},
	{
		entity: "module",
		slot: "case_list_sort_expression",
		path: "caseListConfig.calculatedSorts[].expression",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "case_list_filter",
		path: "caseListConfig.filter",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "search_filter_value",
		path: "caseListConfig.searchFilters[].value",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "case_search_filter",
		path: "caseListConfig.searchCondition",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "case_list_additional_type",
		path: "caseListConfig.additionalCaseTypes[]",
		kind: "case-type-ref",
	},
	{
		entity: "module",
		slot: "search_request_type",
		path: "caseListConfig.searchFilters[].caseType",
		kind: "case-type-ref",
	},
	{
		entity: "module",
		slot: "search_request_related_property",
		path: "caseListConfig.searchFilters[].property",
		kind: "case-property-ref",
	},
	{
		entity: "module",
		slot: "device_lookup_extra_value",
		path: "caseListConfig.deviceLookup.extras[].formula",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "device_lookup_result_key",
		path: "caseListConfig.deviceLookup.resultFormula",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "case_list_lookup_result_property",
		path: "caseListConfig.deviceLookup.resultProperty",
		kind: "case-property-ref",
	},
	{
		entity: "module",
		slot: "search_related_property",
		path: "caseSearchConfig.relatedRecordIdProperty",
		kind: "case-property-ref",
	},
	{
		entity: "module",
		slot: "search_order_property",
		path: "caseSearchConfig.requestOrder[].property",
		kind: "case-property-ref",
	},
	{
		entity: "module",
		slot: "search_filter_order_property",
		path: "caseListConfig.searchFilters[].order[].property",
		kind: "case-property-ref",
	},
	{
		entity: "module",
		slot: "search_filter_property",
		path: "caseListConfig.searchFilters[].target.property",
		kind: "case-property-ref",
	},
	{
		entity: "module",
		slot: "search_filter_ancestor_type",
		path: "caseListConfig.searchFilters[].target.ancestors[].throughCaseType",
		kind: "case-type-ref",
	},
	{
		entity: "module",
		slot: "search_input_property",
		path: "caseListConfig.searchInputs[].property",
		kind: "case-property-ref",
		searchInputKinds: ["simple"],
	},
	{
		entity: "module",
		slot: "search_input_via",
		path: "caseListConfig.searchInputs[].via",
		kind: "relation-path",
		// A bare `RelationPath` — the same structured walk shape the
		// predicate AST embeds, so it shares the AST surface kind and the
		// structural (never string) traversal contract.
		searchInputKinds: ["simple"],
	},
	{
		entity: "module",
		slot: "search_input_default",
		path: "caseListConfig.searchInputs[].default",
		kind: "expression",
		searchInputKinds: ["simple", "advanced", "parameter", "address"],
	},
	{
		entity: "module",
		slot: "search_input_predicate",
		path: "caseListConfig.searchInputs[].predicate",
		kind: "expression",
		searchInputKinds: ["advanced"],
	},
	{
		entity: "module",
		slot: "search_input_options",
		path: "caseListConfig.searchInputs[].options",
		kind: "options-source",
		searchInputKinds: ["simple", "advanced", "parameter"],
		searchInputWidgets: ["select"],
	},
	{
		entity: "module",
		slot: "search_choice_rows",
		path: "caseListConfig.searchInputs[].options.rows",
		kind: "expression",
		searchInputKinds: ["simple", "advanced", "parameter"],
		searchInputWidgets: ["select"],
	},
	{
		entity: "module",
		slot: "search_choice_label",
		path: "caseListConfig.searchInputs[].options.rowLabel",
		kind: "expression",
		searchInputKinds: ["simple", "advanced", "parameter"],
		searchInputWidgets: ["select"],
	},
	{
		entity: "module",
		slot: "search_choice_value",
		path: "caseListConfig.searchInputs[].options.rowValue",
		kind: "expression",
		searchInputKinds: ["simple", "advanced", "parameter"],
		searchInputWidgets: ["select"],
	},
	{
		entity: "module",
		slot: "search_choice_sort",
		path: "caseListConfig.searchInputs[].options.rowSort",
		kind: "expression",
		searchInputKinds: ["simple", "advanced", "parameter"],
		searchInputWidgets: ["select"],
	},
	{
		entity: "module",
		slot: "search_input_required_when",
		path: "caseListConfig.searchInputs[].required.when",
		kind: "expression",
		searchInputKinds: ["simple", "advanced", "parameter"],
	},
	{
		entity: "module",
		slot: "search_input_validation_rule",
		path: "caseListConfig.searchInputs[].validation.rule",
		kind: "expression",
		searchInputKinds: ["simple", "advanced", "parameter"],
	},
	{
		entity: "module",
		slot: "search_input_hidden_value",
		path: "caseListConfig.searchInputs[].value",
		kind: "expression",
		searchInputKinds: ["hidden"],
	},
	{
		entity: "module",
		slot: "search_button_display_condition",
		path: "caseSearchConfig.searchButtonDisplayCondition",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "project_search_parameter",
		path: "caseSearchConfig.projectSearch.defaults[].value",
		kind: "expression",
	},
	{
		entity: "module",
		slot: "project_search",
		path: "caseSearchConfig.projectSearch.searchUuid",
		kind: "entity-uuid",
	},
	{
		entity: "module",
		slot: "excluded_owner_ids",
		path: "caseSearchConfig.excludedOwnerIds",
		kind: "expression",
	},
] as const satisfies readonly ModuleReferenceSlot[];

// ── Slot-id projections ───────────────────────────────────────────
//
// Literal unions derived from the registry data (the `as const`
// entries above), so the validator's `XPathSurface` / `ProseSurface` /
// `ConnectXPathSlot` unions can be asserted equal to the registry in
// `lib/commcare/validator/__tests__/` without a hand-maintained copy.

type FieldSlotEntry = (typeof FIELD_REFERENCE_SLOTS)[number];
type FormSlotEntry = (typeof FORM_REFERENCE_SLOTS)[number];
type ModuleSlotEntry = (typeof MODULE_REFERENCE_SLOTS)[number];

/** Field slot ids carrying an XPath expression (AST-stored) — the
 *  registry side of the validator's `XPathSurface` union; the read
 *  surface is the printed TEXT. */
export type FieldFormLogicSlotId = Extract<
	FieldSlotEntry,
	{ kind: "expression" }
>["slot"];

/** Field slot ids carrying prose — the registry side of the
 *  validator's `ProseSurface` union. */
export type FieldProseSlotId = Extract<
	FieldSlotEntry,
	{ kind: "prose" }
>["slot"];

/** Connect-block XPath slot ids — the registry side of the validator's
 *  `ConnectXPathSlot` union. */
export type ConnectExpressionSlotId = Extract<
	FieldSlotEntry["slot"],
	| "assessment_user_score"
	| "deliver_entity_id"
	| "deliver_entity_name"
	| "deliver_work_area_id"
>;

/** Form-link XPath slot ids — fan-out form carriers validated and emitted
 *  once per link (and, for datum XPath, once per datum). */
export type FormLinkExpressionSlotId = Extract<
	FormSlotEntry,
	{ kind: "expression"; path: `formLinks[]${string}` }
>["slot"];

export type FieldSlotId = FieldSlotEntry["slot"];
export type FormSlotId = FormSlotEntry["slot"];
export type ModuleSlotId = ModuleSlotEntry["slot"];

// ── Applicability helpers ─────────────────────────────────────────

/**
 * Does `slot` exist on a field of `kind` (and, for repeats, of
 * `repeatMode`)? When `kind` is `"repeat"` and no mode is given, the
 * answer is kind-level ("some variant carries it") — mirroring
 * `fieldKindDeclaresKey`'s umbrella behavior.
 */
export function fieldSlotApplies(
	slot: FieldReferenceSlot,
	kind: FieldKind,
	repeatMode?: RepeatMode,
): boolean {
	if (!slot.appliesTo.includes(kind)) return false;
	if (kind === "repeat" && slot.repeatModes && repeatMode !== undefined) {
		return slot.repeatModes.includes(repeatMode);
	}
	return true;
}

/**
 * The reference slots a field of `kind` (narrowed by `repeatMode` when
 * known) carries — the per-kind projection rewriters and extractors
 * iterate instead of a hand-rolled key list.
 */
export function fieldReferenceSlotsFor(
	kind: FieldKind,
	repeatMode?: RepeatMode,
): FieldReferenceSlot[] {
	return FIELD_REFERENCE_SLOTS.filter((slot) =>
		fieldSlotApplies(slot, kind, repeatMode),
	);
}

/** The stored entities needed to resolve an expression address. */
export type ExpressionReadableDoc = Pick<
	BlueprintDoc,
	"fields" | "forms" | "modules" | "localization"
>;

export interface ExpressionCarrierRef {
	readonly entity: "field" | "form" | "module";
	readonly uuid: Uuid;
}

export interface ExpressionSlotValue {
	/** The slot the expression is checked in. A calculated value in prose
	 *  carries its prose slot. */
	readonly ref: SlotContextRef;
	readonly expression: Expression;
	/** The key path from the owner entity to the value, collection positions
	 * included: the walk a scope takes through what encloses the slot. */
	readonly path: readonly (string | number)[];
}

type ExpressionRegistryEntry = Extract<
	FieldSlotEntry | FormSlotEntry | ModuleSlotEntry,
	{ kind: "expression" | "options-source" }
>;

/** A stable address key. Collection positions are never part of identity. A
 *  prose slot keys as its owner and slot, with the option's uuid after them
 *  for a choice label; no prose slot shares a name with an expression slot. */
export function expressionSlotKey(ref: SlotContextRef): string {
	const base = [ref.entity, ref.uuid, ref.slot];
	if (!("member" in ref)) return JSON.stringify(base);
	const member = ref.member;
	if ("name" in member)
		return JSON.stringify([...base, member.name, member.occurrence]);
	if ("optionUuid" in member)
		return JSON.stringify([...base, member.optionUuid]);
	if ("datum" in member) {
		return JSON.stringify([
			...base,
			member.linkUuid,
			datumRefKey(member.datum),
		]);
	}
	if ("linkUuid" in member) return JSON.stringify([...base, member.linkUuid]);
	if ("supplyUuid" in member)
		return JSON.stringify([...base, member.supplyUuid]);
	if ("property" in member) {
		// A write's key is its property through its `via`: two writes of one
		// property, one through `via`, are two slots.
		return JSON.stringify([
			...base,
			member.operationUuid,
			member.property,
			...(member.via === undefined
				? []
				: [
						member.via.map((step) => [
							step.identifier,
							step.throughCaseType ?? null,
						]),
					]),
		]);
	}
	if ("identifier" in member) {
		return JSON.stringify([...base, member.operationUuid, member.identifier]);
	}
	if ("guard" in member)
		return JSON.stringify([...base, member.operationUuid, member.guard]);
	if ("operationUuid" in member) {
		return JSON.stringify([...base, member.operationUuid]);
	}
	if ("rowUuid" in member)
		return JSON.stringify([...base, member.columnUuid, member.rowUuid]);
	if ("tabUuid" in member) return JSON.stringify([...base, member.tabUuid]);
	if ("columnUuid" in member) {
		return JSON.stringify([
			...base,
			member.columnUuid,
			...("branch" in member && member.branch !== undefined
				? [member.branch]
				: []),
		]);
	}
	if ("sortUuid" in member) return JSON.stringify([...base, member.sortUuid]);
	if ("extraUuid" in member) return JSON.stringify([...base, member.extraUuid]);
	if ("filterUuid" in member)
		return JSON.stringify([...base, member.filterUuid]);
	if ("parameterUuid" in member)
		return JSON.stringify([...base, member.parameterUuid]);
	return JSON.stringify([...base, member.searchInputUuid]);
}

/**
 * Resolve the registry walk's array positions to stable member identities.
 * This is the one address implementation used by both enumeration and reads.
 */
function expressionRefForEntry(
	doc: ExpressionReadableDoc,
	owner: ExpressionCarrierRef,
	entry: ExpressionRegistryEntry,
	indices: readonly number[],
): ExpressionSlotRef | undefined {
	const uuid = owner.uuid;
	if (entry.entity === "field") {
		if (entry.slot === "android_app_input") {
			const source = ownRecordValue(doc.fields, uuid);
			if (
				source?.kind !== "text" ||
				source.androidApp?.kind !== "open-app" ||
				indices[0] === undefined
			)
				return undefined;
			return {
				entity: "field",
				uuid,
				slot: entry.slot,
				member: androidAppInputMember(source.androidApp.send, indices[0]),
			};
		}
		return { entity: "field", uuid, slot: entry.slot };
	}
	if (entry.entity === "module") {
		const mod = ownRecordValue(doc.modules, uuid);
		if (mod === undefined) return undefined;
		switch (entry.slot) {
			case "module_badge":
			case "module_display_condition":
			case "case_list_action_condition":
			case "device_lookup_result_key":
			case "case_list_filter":
			case "case_form_context_line":
			case "case_search_filter":
			case "search_button_display_condition":
			case "excluded_owner_ids":
				return { entity: "module", uuid, slot: entry.slot };
			case "device_lookup_extra_value": {
				const extra =
					mod.caseListConfig?.deviceLookup?.extras[indices[0] ?? -1];
				return extra && "uuid" in extra
					? {
							entity: "module",
							uuid,
							slot: entry.slot,
							member: { extraUuid: extra.uuid },
						}
					: undefined;
			}
			case "case_list_mapping_condition": {
				const column = mod.caseListConfig?.columns[indices[0] ?? -1];
				if (column?.kind !== "id-mapping" && column?.kind !== "image-map")
					return undefined;
				const row = column.mapping[indices[1] ?? -1];
				return row?.uuid === undefined
					? undefined
					: {
							entity: "module",
							uuid,
							slot: entry.slot,
							member: { columnUuid: column.uuid, rowUuid: row.uuid },
						};
			}
			case "case_list_sort_expression": {
				const sort = mod.caseListConfig?.calculatedSorts?.[indices[0] ?? -1];
				return sort === undefined
					? undefined
					: {
							entity: "module",
							uuid,
							slot: entry.slot,
							member: { sortUuid: sort.uuid },
						};
			}
			case "case_detail_tab_filter":
			case "case_detail_tab_rows":
			case "case_detail_tab_condition": {
				const tab = mod.caseListConfig?.detailTabs?.[indices[0] ?? -1];
				return (
					tab && {
						entity: "module",
						uuid,
						slot: entry.slot,
						member: { tabUuid: tab.uuid },
					}
				);
			}
			case "search_filter_value": {
				const filter = mod.caseListConfig?.searchFilters?.[indices[0] ?? -1];
				return filter === undefined
					? undefined
					: {
							entity: "module",
							uuid,
							slot: entry.slot,
							member: { filterUuid: filter.uuid },
						};
			}
			case "case_list_column_expression": {
				const column = mod.caseListConfig?.columns[indices[0] ?? -1];
				return column === undefined
					? undefined
					: {
							entity: "module",
							uuid,
							slot: entry.slot,
							member: {
								columnUuid: column.uuid,
								...(entry.path ===
									"caseListConfig.columns[].searchResultCalculation.expression" && {
									branch: "search-result" as const,
								}),
							},
						};
			}
			case "project_search_parameter": {
				const parameter = projectSearchOf(mod)?.defaults[indices[0] ?? -1];
				return parameter === undefined
					? undefined
					: {
							entity: "module",
							uuid,
							slot: entry.slot,
							member: { parameterUuid: parameter.uuid },
						};
			}
			case "search_input_default":
			case "search_input_predicate":
			case "search_input_options":
			case "search_choice_rows":
			case "search_choice_label":
			case "search_choice_value":
			case "search_choice_sort":
			case "search_input_required_when":
			case "search_input_validation_rule":
			case "search_input_hidden_value": {
				const input = mod.caseListConfig?.searchInputs?.[indices[0] ?? -1];
				return input === undefined
					? undefined
					: {
							entity: "module",
							uuid,
							slot: entry.slot,
							member: { searchInputUuid: input.uuid },
						};
			}
			default: {
				const exhaustive: never = entry;
				return exhaustive;
			}
		}
	}
	const form = ownRecordValue(doc.forms, uuid);
	if (form === undefined) return undefined;
	switch (entry.slot) {
		case "form_entry_value":
		case "form_selection_source": {
			const row = (
				entry.slot === "form_entry_value"
					? form.computedDatums
					: entry.path === "shadowOf.selections[].source.value"
						? form.shadowOf?.selections
						: form.caseSelections
			)?.[indices[0] ?? -1];
			return row
				? {
						entity: "form",
						uuid,
						slot: entry.slot,
						member: {
							supplyUuid: "selection" in row ? row.selection : row.uuid,
						},
					}
				: undefined;
		}
		case "form_badge":
		case "form_display_condition":
		case "form_open_condition":
		case "form_close_condition":
			return { entity: "form", uuid, slot: entry.slot };
		case "form_link_condition": {
			const link = form.formLinks?.[indices[0] ?? -1];
			return link === undefined
				? undefined
				: {
						entity: "form",
						uuid,
						slot: entry.slot,
						member: { linkUuid: link.uuid },
					};
		}
		case "form_link_datum_xpath": {
			if (entry.path === "otherwise.datums[].xpath") {
				const otherwise = form.otherwise;
				const datum =
					otherwise?.kind === "link"
						? otherwise.datums?.[indices[0] ?? -1]
						: undefined;
				return otherwise?.kind !== "link" || datum === undefined
					? undefined
					: {
							entity: "form",
							uuid,
							slot: entry.slot,
							member: { linkUuid: otherwise.uuid, datum: datum.name },
						};
			}
			const link = form.formLinks?.[indices[0] ?? -1];
			const datum = link?.datums?.[indices[1] ?? -1];
			return link === undefined || datum === undefined
				? undefined
				: {
						entity: "form",
						uuid,
						slot: entry.slot,
						member: { linkUuid: link.uuid, datum: datum.name },
					};
		}
		case "case_operation_target_expression":
		case "case_operation_condition":
		case "case_operation_close_condition":
		case "case_operation_name":
		case "case_operation_owner":
		case "case_operation_type_condition":
		case "case_operation_type_expression":
		case "case_operation_retype_expression":
		case "case_operation_retype_condition":
		case "case_operation_owner_condition":
		case "case_operation_later_owner":
		case "case_operation_later_owner_condition":
		case "case_operation_modified_at":
		case "case_operation_modified_by":
		case "case_operation_rename_condition":
		case "case_operation_rename": {
			const operation = form.caseOperations?.[indices[0] ?? -1];
			return operation === undefined
				? undefined
				: {
						entity: "form",
						uuid,
						slot: entry.slot,
						member: { operationUuid: operation.uuid },
					};
		}
		case "case_operation_guard_type_expression": {
			const operation = form.caseOperations?.[indices[0] ?? -1];
			const formula = operation?.guardTypeExpressions?.[indices[1] ?? -1];
			return operation === undefined || formula === undefined
				? undefined
				: {
						entity: "form",
						uuid,
						slot: entry.slot,
						member: { operationUuid: operation.uuid, guard: formula.guard },
					};
		}
		case "case_operation_write_value":
		case "case_operation_write_condition": {
			const operation = form.caseOperations?.[indices[0] ?? -1];
			const write = operation?.writes?.[indices[1] ?? -1];
			return operation === undefined || write === undefined
				? undefined
				: {
						entity: "form",
						uuid,
						slot: entry.slot,
						member: {
							operationUuid: operation.uuid,
							property: write.property,
							...(write.via === undefined ? {} : { via: write.via }),
						},
					};
		}
		case "case_operation_link_target_expression": {
			const operation = form.caseOperations?.[indices[0] ?? -1];
			const link = operation?.links?.[indices[1] ?? -1];
			return operation === undefined || link === undefined
				? undefined
				: {
						entity: "form",
						uuid,
						slot: entry.slot,
						member: {
							operationUuid: operation.uuid,
							identifier: link.identifier,
						},
					};
		}
		default: {
			const exhaustive: never = entry;
			return exhaustive;
		}
	}
}

function visitExpressionSlots(
	doc: ExpressionReadableDoc,
	owner: ExpressionCarrierRef,
	visit: (
		holder: Record<string, unknown>,
		key: string,
		value: unknown,
		ref: SlotContextRef,
		path: readonly (string | number)[],
	) => void,
	onlySlot?: SlotContextRef["slot"],
): void {
	const entity =
		owner.entity === "field"
			? ownRecordValue(doc.fields, owner.uuid)
			: owner.entity === "form"
				? ownRecordValue(doc.forms, owner.uuid)
				: ownRecordValue(doc.modules, owner.uuid);
	if (entity === undefined) return;
	const entries =
		owner.entity === "field"
			? FIELD_REFERENCE_SLOTS
			: owner.entity === "form"
				? FORM_REFERENCE_SLOTS
				: MODULE_REFERENCE_SLOTS;
	for (const entry of entries) {
		if (entry.kind !== "expression" && entry.kind !== "options-source") {
			continue;
		}
		if (onlySlot !== undefined && entry.slot !== onlySlot) continue;
		if (entry.entity === "field" && owner.entity === "field") {
			const field = ownRecordValue(doc.fields, owner.uuid);
			if (
				field === undefined ||
				!fieldSlotApplies(
					entry,
					field.kind,
					field.kind === "repeat" ? field.repeat_mode : undefined,
				)
			) {
				continue;
			}
		}
		const path =
			entry.kind === "options-source" ? `${entry.path}.filter` : entry.path;
		const segments = path.split(".");
		walkSlotValues(entity, segments, [], (holder, key, value, indices) => {
			const ref = expressionRefForEntry(doc, owner, entry, indices);
			if (ref !== undefined)
				visit(holder, key, value, ref, concreteSlotPath(segments, indices));
		});
	}
	if (owner.entity === "field") visitProseValues(doc, owner, visit, onlySlot);
}

/** A field's calculated values in prose, after its expression entries: each
 *  applicable prose entry in registry order and, within a template, each
 *  `value` part in part order, addressed by its prose slot and the concrete
 *  key path to the part's expression. */
function visitProseValues(
	doc: ExpressionReadableDoc,
	owner: ExpressionCarrierRef,
	visit: (
		holder: Record<string, unknown>,
		key: string,
		value: unknown,
		ref: SlotContextRef,
		path: readonly (string | number)[],
	) => void,
	onlySlot: SlotContextRef["slot"] | undefined,
): void {
	const field = ownRecordValue(doc.fields, owner.uuid);
	if (field === undefined) return;
	for (const entry of FIELD_REFERENCE_SLOTS) {
		if (entry.kind !== "prose") continue;
		if (onlySlot !== undefined && entry.slot !== onlySlot) continue;
		if (
			!fieldSlotApplies(
				entry,
				field.kind,
				field.kind === "repeat" ? field.repeat_mode : undefined,
			)
		)
			continue;
		const segments = entry.path.split(".");
		walkSlotValues(field, segments, [], (_holder, _key, template, indices) => {
			const ref = proseRefForEntry(field, owner.uuid, entry.slot, indices);
			if (ref === undefined) return;
			const parts = (template as { parts?: unknown } | undefined)?.parts;
			if (!Array.isArray(parts)) return;
			const base = concreteSlotPath(segments, indices);
			parts.forEach((part: unknown, index) => {
				if (
					typeof part !== "object" ||
					part === null ||
					(part as { kind?: unknown }).kind !== "value"
				)
					return;
				const holder = part as Record<string, unknown>;
				visit(holder, "expression", holder.expression, ref, [
					...base,
					"parts",
					index,
					"expression",
				]);
			});
		});
	}
}

/** The prose slot a registry walk position names: an option label carries
 *  its option's uuid. */
function proseRefForEntry(
	field: object,
	uuid: Uuid,
	slot: FieldProseSlotId,
	indices: readonly number[],
): ProseSlotRef | undefined {
	if (slot !== "option_label" && slot !== "option_extended_text")
		return { entity: "field", uuid, slot };
	const options = (
		field as { optionsSource?: { options?: readonly { uuid?: Uuid }[] } }
	).optionsSource?.options;
	const optionUuid = options?.[indices[0] ?? -1]?.uuid;
	return optionUuid === undefined
		? undefined
		: { entity: "field", uuid, slot, member: { optionUuid } };
}

/** A registry path with each `[]` fan-out replaced by the position the walk chose. */
function concreteSlotPath(
	segments: readonly string[],
	indices: readonly number[],
): (string | number)[] {
	const path: (string | number)[] = [];
	let fanOut = 0;
	for (const segment of segments) {
		if (segment.endsWith("[]")) {
			path.push(segment.slice(0, -2), indices[fanOut] ?? -1);
			fanOut++;
		} else path.push(segment);
	}
	return path;
}

interface TranslatedFieldProse {
	ref: ProseSlotRef;
	template: ProseTemplate;
	language: string;
	unitId: string;
	indices: number[];
}

type Translations = NonNullable<BlueprintDoc["localization"]>["translations"];
type IndependentEntries = ReadonlyMap<
	string,
	readonly { readonly language: string; readonly entry: TranslationEntry }[]
>;

/** Each unit's independent-value translations, an answer of the
 * translations record (`answers.ts`). */
const independentEntries: (translations: Translations) => IndependentEntries =
	partAnswer(
		"independent translation entries",
		(translations: Translations) => {
			const byUnit = new Map<
				string,
				{ language: string; entry: TranslationEntry }[]
			>();
			for (const [language, entries] of Object.entries(translations)) {
				for (const [unitId, entry] of Object.entries(entries)) {
					if (entry.valueMode !== "independent-values") continue;
					const held = byUnit.get(unitId);
					if (held === undefined) byUnit.set(unitId, [{ language, entry }]);
					else held.push({ language, entry });
				}
			}
			return byUnit;
		},
	);

/** Translations with their own live references. The field supplies the
 * expression site even though the target text lives in the app overlay. */
export function translatedFieldProse(
	localization: BlueprintDoc["localization"],
	field: Field,
): TranslatedFieldProse[] {
	const result: TranslatedFieldProse[] = [];
	if (localization === undefined) return result;
	const byUnit = independentEntries(localization.translations);
	if (!byUnit.size) return result;
	for (const entry of FIELD_REFERENCE_SLOTS) {
		if (entry.kind !== "prose") continue;
		if (
			!fieldSlotApplies(
				entry,
				field.kind,
				field.kind === "repeat" ? field.repeat_mode : undefined,
			)
		)
			continue;
		for (const { value: source, indices } of readSlotValues(
			field,
			entry.path,
		)) {
			const ref = proseRefForEntry(field, field.uuid, entry.slot, indices);
			if (source === undefined || ref === undefined) continue;
			const unitId =
				"member" in ref
					? makeTranslationUnitId(
							"field",
							field.uuid,
							ref.slot === "option_label" ? "option" : "option_extended_text",
							ref.member.optionUuid,
						)
					: makeTranslationUnitId("field", field.uuid, ref.slot);
			const targets = byUnit.get(unitId);
			if (targets === undefined) continue;
			const fingerprint = translationSourceFingerprint(
				"prose",
				source as ProseTemplate,
			);
			for (const { language, entry: translated } of targets) {
				if (typeof translated.value === "string") continue;
				if (
					translationSourceFingerprintsEqual(
						fingerprint,
						translated.sourceFingerprint,
					)
				)
					result.push({
						ref,
						template: translated.value,
						language,
						unitId,
						indices: [...indices],
					});
			}
		}
	}
	return result;
}

/** Present expressions on one owner, in registry and collection order, then a
 *  field's calculated values in prose under their prose slots. */
export function expressionSlotValues(
	doc: ExpressionReadableDoc,
	owner: ExpressionCarrierRef,
): readonly ExpressionSlotValue[] {
	const source = ownerExpressionSlotValues(doc, owner);
	if (owner.entity !== "field" || doc.localization === undefined) return source;
	const field = ownRecordValue(doc.fields, owner.uuid);
	if (field === undefined) return source;
	const additional: ExpressionSlotValue[] = [];
	for (const { ref, template, language, unitId } of translatedFieldProse(
		doc.localization,
		field,
	)) {
		template.parts.forEach((part, index) => {
			if (part.kind === "value")
				additional.push({
					ref,
					expression: part.expression,
					path: [
						"localization",
						"translations",
						language,
						unitId,
						"value",
						"parts",
						index,
						"expression",
					],
				});
		});
	}
	return additional.length === 0 ? source : [...source, ...additional];
}

function ownerExpressionSlotValues(
	doc: ExpressionReadableDoc,
	owner: ExpressionCarrierRef,
): readonly ExpressionSlotValue[] {
	if (owner.entity === "field") {
		const field = ownRecordValue(doc.fields, owner.uuid);
		return field === undefined ? [] : fieldSlotValues(field, owner.uuid);
	}
	if (owner.entity === "form") {
		const form = ownRecordValue(doc.forms, owner.uuid);
		return form === undefined ? [] : formSlotValues(form, owner.uuid);
	}
	const mod = ownRecordValue(doc.modules, owner.uuid);
	return mod === undefined ? [] : moduleSlotValues(mod, owner.uuid);
}

/** The expression values of the owner `doc` holds, in walk order. */
function collectSlotValues(
	doc: ExpressionReadableDoc,
	owner: ExpressionCarrierRef,
): ExpressionSlotValue[] {
	const values: ExpressionSlotValue[] = [];
	visitExpressionSlots(doc, owner, (_holder, _key, value, ref, path) => {
		if (isExpression(value)) values.push({ ref, expression: value, path });
	});
	return values;
}

/*
 * Each owner's expression values. The walk reads the owner's own record
 * value alone (`visitExpressionSlots`, `expressionRefForEntry`), so its
 * answer is a part answer of that record (`answers.ts`), walked over a
 * holder of the record alone: documents that share an unchanged module, form
 * or field, as a document under a declaration choice shares the reading's,
 * walk it once. The owner's uuid is a key part, since the slots a walk names
 * carry it.
 */
const fieldSlotValues = partAnswerBy(
	"field expression slot values",
	(uuid: Uuid) => uuid,
	(field: Field, uuid) =>
		collectSlotValues(
			{ fields: { [uuid]: field }, forms: {}, modules: {} },
			{ entity: "field", uuid },
		),
);

const formSlotValues = partAnswerBy(
	"form expression slot values",
	(uuid: Uuid) => uuid,
	(form: Form, uuid) =>
		collectSlotValues(
			{ fields: {}, forms: { [uuid]: form }, modules: {} },
			{ entity: "form", uuid },
		),
);

const moduleSlotValues = partAnswerBy(
	"module expression slot values",
	(uuid: Uuid) => uuid,
	(mod: Module, uuid) =>
		collectSlotValues(
			{ fields: {}, forms: {}, modules: { [uuid]: mod } },
			{ entity: "module", uuid },
		),
);

/** Read one stored expression without parsing or a second address vocabulary. */
export function expressionSlotValue(
	doc: ExpressionReadableDoc,
	ref: ExpressionSlotRef,
): Expression | undefined {
	let expression: Expression | undefined;
	const key = expressionSlotKey(ref);
	visitExpressionSlots(
		doc,
		ref,
		(_holder, _key, value, at) => {
			if (expressionSlotKey(at) === key && isExpression(value))
				expression = value;
		},
		ref.slot,
	);
	return expression;
}

/** Rewrite present registered expression values by their stable address.
 * Shape-changing migrations and fixture assembly can inspect raw source before
 * admission; normal consumers use the typed expression readers above. */
export function rewriteExpressionSlotValues(
	doc: ExpressionReadableDoc,
	owner: ExpressionCarrierRef,
	rewrite: (value: unknown, ref: SlotContextRef) => unknown,
): number {
	let changed = 0;
	visitExpressionSlots(doc, owner, (holder, key, value, ref) => {
		const next = rewrite(value, ref);
		if (next === value) return;
		holder[key] = next;
		changed++;
	});
	return changed;
}

// ── Slot-path value walker ────────────────────────────────────────
//
// One traversal interprets the registry's path grammar — `.` for
// object steps, a `[]` suffix for array fan-out (e.g.
// `optionsSource.options[].label`, `formLinks[].datums[].xpath`,
// `data_source.ids_query`) — so the schema-resolving audit test, the
// write-side rewriter, and the read accessor
// (`expressionSource.ts`) interpret one vocabulary. Total over any
// value shape: a missing key, a non-object step, or a non-array under
// a `[]` segment resolves to zero visits rather than a throw
// (optional slots are absent on most entities — that is the normal
// case, not an error).

/**
 * One string value a slot path resolved to on a live entity.
 * `indices` carries the array index chosen at each `[]` fan-out step,
 * outermost first (empty for scalar paths), so callers can pair the
 * value with sibling data on the same element (an option's `value`
 * next to its `label`).
 */
export interface SlotStringEntry {
	readonly indices: readonly number[];
	readonly text: string;
}

/**
 * Rewrite every string value a registry slot `path` resolves to on a
 * live entity, in place. Only non-empty strings whose rewritten form
 * differs are written back. Returns the number of leaf values changed.
 */
export function rewriteSlotStrings(
	entity: unknown,
	path: string,
	rewrite: (value: string) => string,
): number {
	let changed = 0;
	walkSlotStrings(entity, path.split("."), [], (holder, key, value) => {
		if (value.length === 0) return;
		const next = rewrite(value);
		if (next === value) return;
		holder[key] = next;
		changed++;
	});
	return changed;
}

/**
 * Read every string value a registry slot `path` resolves to on a
 * live entity, in resolution (array) order. Empty strings are
 * reported as-is — emptiness policy belongs to the caller (the
 * validator's blank-skip rules differ per slot), not the walk.
 */
export function readSlotStrings(
	entity: unknown,
	path: string,
): SlotStringEntry[] {
	const entries: SlotStringEntry[] = [];
	walkSlotStrings(entity, path.split("."), [], (_holder, _key, text, indices) =>
		entries.push({ indices, text }),
	);
	return entries;
}

/** One non-absent value a slot path resolved to — the shape-agnostic
 *  sibling of `SlotStringEntry` for slots whose stored value is a
 *  structure (the expression AST) rather than a string. */
export interface SlotValueEntry {
	readonly indices: readonly number[];
	readonly value: unknown;
}

/**
 * Read every present value a registry slot `path` resolves to,
 * whatever its shape. Absent keys resolve to zero visits; the caller
 * owns narrowing the value (`isExpression` et al).
 */
export function readSlotValues(
	entity: unknown,
	path: string,
): SlotValueEntry[] {
	const entries: SlotValueEntry[] = [];
	walkSlotValues(entity, path.split("."), [], (_holder, _key, value, indices) =>
		entries.push({ indices, value }),
	);
	return entries;
}

/**
 * Replace every present value a registry slot `path` resolves to, in
 * place. `rewrite` returns the replacement (returning the same
 * reference leaves the slot untouched). The migration converter and
 * shape-changing one-time passes drive this; steady-state code reads
 * via `readSlotValues` and mutates leaves structurally.
 */
export function rewriteSlotValues(
	entity: unknown,
	path: string,
	rewrite: (value: unknown) => unknown,
): number {
	let changed = 0;
	walkSlotValues(entity, path.split("."), [], (holder, key, value) => {
		const next = rewrite(value);
		if (next === value) return;
		holder[key] = next;
		changed++;
	});
	return changed;
}

function walkSlotStrings(
	node: unknown,
	segments: readonly string[],
	indices: readonly number[],
	visit: (
		holder: Record<string, unknown>,
		key: string,
		value: string,
		indices: readonly number[],
	) => void,
): void {
	walkSlotValues(node, segments, indices, (holder, key, value, at) => {
		if (typeof value === "string") visit(holder, key, value, at);
	});
}

function walkSlotValues(
	node: unknown,
	segments: readonly string[],
	indices: readonly number[],
	visit: (
		holder: Record<string, unknown>,
		key: string,
		value: unknown,
		indices: readonly number[],
	) => void,
): void {
	const head = segments[0];
	if (head === undefined || node === null || typeof node !== "object") {
		return;
	}
	const fanOut = head.endsWith("[]");
	const key = fanOut ? head.slice(0, -2) : head;
	const value = (node as Record<string, unknown>)[key];
	const rest = segments.slice(1);

	if (fanOut) {
		if (!Array.isArray(value)) return;
		value.forEach((element, index) => {
			if (rest.length === 0)
				visit(
					value as unknown as Record<string, unknown>,
					String(index),
					element,
					[...indices, index],
				);
			else walkSlotValues(element, rest, [...indices, index], visit);
		});
		return;
	}

	if (rest.length > 0) {
		walkSlotValues(value, rest, indices, visit);
		return;
	}

	if (value === undefined) return;
	visit(node as Record<string, unknown>, key, value, indices);
}

// ── Non-reference classification ──────────────────────────────────
//
// Every schema key that does NOT carry a reference, with the reason it
// doesn't. The audit test requires each schema leaf to appear either
// in the registry above or here — so this map is the reviewed record
// of "looked at it, it's not a reference", and a new key that lands in
// neither fails the audit until a human classifies it.

export type NonReferenceReason =
	/** Stable entity identity (uuid) — never points elsewhere. */
	| "identity"
	/** Declares a name other slots reference (field id, search-input
	 *  name, connect sub-config id) — the referent, not a reference. */
	| "declaration"
	/** Union/enum discriminator selecting a schema arm or behavior. */
	| "discriminator"
	/** Plain configuration value (number / boolean / closed enum /
	 *  format pattern) with no naming power. */
	| "config"
	/** Static display text no emitter or validator scans for refs. */
	| "display-text"
	/** Literal data value compared against case/form data at runtime
	 *  (option values, mapping values, close-condition answers). */
	| "data-literal"
	/** Media `MediaAssetId` slot — owned by the `mediaRefs.ts` walk. */
	| "media"
	/** CommCare wire-vocabulary token (a session-datum name the target
	 *  form's entry expects), not a blueprint-entity reference. */
	| "wire-token"
	/** An identity a form's case choice reads (its list menu, an earlier
	 *  choice, a question, a worker property, a lookup table or column, its
	 *  case type). The choice's one slot, `form_selection_source`, owns
	 *  them: `referenceIndex.extractFormEdges` and the lookup reference walk
	 *  follow each under that slot, so no second slot names them. */
	| "selection-source"
	/** An identity a form's opening assignment reads (its destination
	 *  question, its supplying choice, the case types its connections pass
	 *  through and the property it copies). `referenceIndex.extractFormEdges`
	 *  follows each under the `opening_assignment` slot, and a property
	 *  rename rewrites it (`casePropertyRenames.ts`). */
	| "opening-assignment"
	/** The ordinary form a second entry opens (`Form.shadowOf.form`).
	 *  `referenceIndex.extractFormEdges` follows it under the `shared_form`
	 *  slot, so removing that form names every entry that opens it
	 *  (`lib/doc/sharedFormDependents.ts`). */
	| "shared-form"
	/** A link within one Search screen, maintained by its input/group edits
	 *  and checked against that screen's input and group definitions. */
	| "search-input-connection";

export const NON_REFERENCE_FIELD_PATHS: Readonly<
	Record<string, NonReferenceReason>
> = {
	uuid: "identity",
	id: "declaration",
	kind: "discriminator",
	"activity.kind": "discriminator",
	"activity.name": "display-text",
	"activity.description": "display-text",
	"activity.estimatedHours": "config",
	"androidApp.kind": "discriminator",
	"androidApp.action": "config",
	"androidApp.send[].name": "config",
	"androidApp.receive[].name": "config",
	repeat_mode: "discriminator",
	// That a count-bound repeat keeps HQ's calculated count node in its
	// submission: one literal, naming nothing.
	countCarrier: "config",
	// A query repeat's held placement: a closed enum, naming nothing.
	placement: "config",
	// A query repeat's chosen row timing and a Hidden Value's chosen answer
	// type: closed enums, naming nothing.
	rowTiming: "config",
	answerType: "config",
	// Display flags: a group shown on one screen, a label (a field's or a
	// choice's) or a help text written with no markdown form, and a Text
	// question's number keypad. Literals, naming nothing.
	fieldList: "config",
	plainLabel: "config",
	plainHelp: "config",
	caseNameUsesSavedValidation: "config",
	caseNameUsesSavedRequired: "config",
	keypad: "config",
	choiceLayout: "config",
	inputWidth: "config",
	addressLookup: "config",
	sendTopics: "config",
	receiveFrom: "config",
	hintPlacement: "config",
	scanOnOpen: "config",
	canEditScan: "config",
	calendar: "config",
	clock: "config",
	locationPicker: "config",
	captureSource: "config",
	overlaySize: "config",
	recorder: "config",
	pauseRecording: "config",
	selectableText: "config",
	banner: "config",
	compact: "config",
	collapse: "config",
	border: "config",
	itemsPerRow: "config",
	repeatsPerRow: "config",
	textAlignment: "config",
	webSignature: "config",
	maxDimension: "config",
	// A message's Android confirmation box and a question's HQ form
	// designer lock: literals, naming nothing.
	askForConfirmation: "config",
	lockedInHq: "config",
	// The namespace a receiving service identifies a hidden value by: a
	// literal URI, naming nothing in the document.
	answerNamespace: "config",
	// Where the answer is submitted, apart from its screen. The parent is a
	// group's UUID resolved by `submissionLayout.ts`, whose invalid-reference
	// finding gates a change that leaves it naming nothing; no expression
	// reads it.
	"submissionPlacement.parent": "config",
	"optionsSource.options[].plainLabel": "config",
	label_media: "media",
	help_media: "media",
	retainedMedia: "media",
	"optionsSource.kind": "discriminator",
	"optionsSource.status": "config",
	// Across a worker's whole restore these names may belong to several
	// types. The cases arm binds label and sort to its one declared type
	// through the options-source reference slot.
	"optionsSource.labelProperty": "config",
	"optionsSource.sortProperty": "config",
	"optionsSource.propertyMatch.property": "config",
	"optionsSource.propertyMatch.alternateProperty": "config",
	"optionsSource.propertyMatch.text": "data-literal",
	"optionsSource.propertyMatch.alternateText": "data-literal",
	"optionsSource.propertyMatch.requireBoth": "config",
	"optionsSource.options[].uuid": "identity",
	"optionsSource.options[].value": "data-literal",
	"optionsSource.options[].media": "media",
};

export const NON_REFERENCE_FORM_PATHS: Readonly<
	Record<string, NonReferenceReason>
> = {
	uuid: "identity",
	// The records a form opens with: a choice's identity, its name and tag,
	// and the identities its source reads, which `form_selection_source`
	// owns. A computed value's key and a held tag are the session and block
	// names HQ keeps; the submit label is the finish button's text.
	"caseSelections[].uuid": "identity",
	"caseSelections[].name": "display-text",
	"caseSelections[].tag": "wire-token",
	"caseSelections[].caseType": "selection-source",
	"caseSelections[].automaticDetailsMenu.kind": "discriminator",
	"caseSelections[].automaticDetailsMenu.module": "selection-source",
	"caseSelections[].automaticDetailsMenu.id": "wire-token",
	"caseSelections[].source.kind": "discriminator",
	"caseSelections[].source.module": "selection-source",
	"caseSelections[].source.selection": "selection-source",
	"caseSelections[].source.identifier": "wire-token",
	"caseSelections[].source.under.selection": "selection-source",
	"caseSelections[].source.under.identifier": "wire-token",
	"caseSelections[].source.under.relationship": "config",
	"caseSelections[].source.under.relationship.question": "selection-source",
	"caseSelections[].source.property.kind": "discriminator",
	"caseSelections[].source.property.field": "selection-source",
	"caseSelections[].source.property.userPropertyUuid": "selection-source",
	"caseSelections[].source.table": "selection-source",
	"caseSelections[].source.column": "selection-source",
	// A second entry: the form it opens, and its ordered choices, each a
	// replacement naming one of that form's choices or an extra choice of
	// its own, classified as a form's own choices are.
	"shadowOf.form": "shared-form",
	"shadowOf.selections[].kind": "discriminator",
	"shadowOf.selections[].selection": "selection-source",
	"shadowOf.selections[].uuid": "identity",
	"shadowOf.selections[].name": "display-text",
	"shadowOf.selections[].tag": "wire-token",
	"shadowOf.selections[].caseType": "selection-source",
	"shadowOf.selections[].automaticDetailsMenu.kind": "discriminator",
	"shadowOf.selections[].automaticDetailsMenu.module": "selection-source",
	"shadowOf.selections[].automaticDetailsMenu.id": "wire-token",
	"shadowOf.selections[].source.kind": "discriminator",
	"shadowOf.selections[].source.module": "selection-source",
	"shadowOf.selections[].source.selection": "selection-source",
	"shadowOf.selections[].source.identifier": "wire-token",
	"shadowOf.selections[].source.under.selection": "selection-source",
	"shadowOf.selections[].source.under.identifier": "wire-token",
	"shadowOf.selections[].source.under.relationship": "config",
	"shadowOf.selections[].source.under.relationship.question":
		"selection-source",
	"shadowOf.selections[].source.property.kind": "discriminator",
	"shadowOf.selections[].source.property.field": "selection-source",
	"shadowOf.selections[].source.property.userPropertyUuid": "selection-source",
	"shadowOf.selections[].source.table": "selection-source",
	"shadowOf.selections[].source.column": "selection-source",
	"computedDatums[].uuid": "identity",
	"computedDatums[].key": "wire-token",
	heldSelectionTags: "wire-token",
	// A value a record supplies to a question when the form opens, and the
	// marker that an adopted basic form keeps its saved load map.
	"openingAssignments[].uuid": "identity",
	"openingAssignments[].field": "opening-assignment",
	"openingAssignments[].source.kind": "discriminator",
	"openingAssignments[].source.selection": "opening-assignment",
	"openingAssignments[].via": "opening-assignment",
	"openingAssignments[].property": "opening-assignment",
	heldBasicOpening: "config",
	heldOpeningOrder: "config",
	"caseChangeGroups[].group": "wire-token",
	"caseChangeGroups[].parent": "config",
	"caseChangeGroups[].defaultPosition": "config",
	"caseChangeGroups[].beforeDataField": "config",
	"caseChangeGroups[].beforeControlField": "config",
	"caseChangeGroups[].selectedRowGroups[].group": "wire-token",
	"caseChangeGroups[].selectedRowGroups[].children[]": "wire-token",
	"submitLabel.text": "display-text",
	"submissionConfirmation.text": "display-text",
	"submissionConfirmation.otherAccountLanguages": "display-text",
	// An owned entry point declares identity and an external name; it has no expression or foreign reference.
	"entryPoint.uuid": "identity",
	"entryPoint.id": "declaration",
	"entryPoint.ignoreDisplayConditions": "config",
	// The form's own case creations whose IDs a deep link supplies: UUIDs of
	// this form's case operations, like a column order's column UUIDs. No
	// rename follows them; the commit gate places a finding on one that no
	// longer names a creation on the form's frame.
	"entryCaseCreations[]": "identity",
	...Object.fromEntries(
		formBehaviorRoles.flatMap((role) => [
			[`${role}.carrier.role`, "discriminator" as const],
			[`${role}.alsoUsedBy[].role`, "discriminator" as const],
		]),
	),
	id: "declaration",
	name: "display-text",
	// The submitted answer envelope's element name: the name every absolute
	// answer path starts with, never a reference to another entity.
	dataRootName: "declaration",
	type: "discriminator",
	purpose: "display-text",
	postSubmit: "config",
	hiddenFromMenu: "config",
	// The form's text formatting switch: a literal, naming nothing.
	plainText: "config",
	// The form's own location request switch: a literal, naming nothing.
	captureLocation: "config",
	"formLinks[].uuid": "identity",
	"otherwise.kind": "discriminator",
	"otherwise.destination": "config",
	"otherwise.uuid": "identity",
	"caseOperations[].uuid": "identity",
	"caseOperations[].id": "declaration",
	"caseOperations[].action": "discriminator",
	"caseOperations[].guardTypeExpressions[].guard": "discriminator",
	"caseOperations[].closeAfter": "config",
	"caseOperations[].target.kind": "discriminator",
	"caseOperations[].target.shareKeyAcrossRows": "config",
	"caseOperations[].links[].identifier": "wire-token",
	"caseOperations[].links[].target.kind": "discriminator",
	"caseOperations[].links[].target.shareKeyAcrossRows": "config",
	"caseOperations[].links[].relationship": "config",
	"caseOperations[].links[].keepTargetId": "config",
	"caseOperations[].links[].nativeIndex": "config",
	"caseOperations[].writes[].onlyIfChanged": "config",
	"caseOperations[].writes[].fromLinkedRecord": "config",
	"caseOperations[].writes[].nativeScalar": "config",
	"caseOperations[].writes[].untypedAnswer": "config",
	"caseOperations[].writes[].reservedName": "config",
	"caseOperations[].writes[].requiresPresentAnswer": "config",
	"caseOperations[].nameOnlyIfChanged": "config",
	"caseOperations[].keepNameText": "config",
	"caseOperations[].ownerAfterCreate.keepOwnerTextAfterWrites": "config",
	"caseOperations[].ownerAfterCreate.nativeUpdate.position": "config",
	"caseOperations[].ownerAfterCreate.nativeUpdate.raw": "config",
	"caseOperations[].ownerAfterCreate.nativeUpdate.guarded": "config",
	"caseOperations[].renameOnlyIfChanged": "config",
	"caseOperations[].ownerOnlyIfChanged": "config",
	// Imported case-type calculations contain literal pieces only.
	// The checked caseType above supplies the case catalog reference.
	"caseOperations[].typeChoice.reapplyPrimaryAtEnd": "config",
	"caseOperations[].typeChoice.keepPrimaryGuardLabel": "config",
	"caseOperations[].typeCalculation.kind": "discriminator",
	"caseOperations[].typeCalculation.parts[].kind": "discriminator",
	"caseOperations[].typeCalculation.parts[].term.kind": "discriminator",
	"caseOperations[].typeCalculation.parts[].term.value": "config",
	// A held placement names the slot or the block CommCare HQ keeps the
	// change in: closed enums, an index, and the element names of a Save to
	// Case block's path in the form's source.
	"caseOperations[].placement.kind": "discriminator",
	"caseOperations[].placement.slot": "discriminator",
	"caseOperations[].placement.index": "config",
	"caseOperations[].placement.path": "wire-token",
	"caseOperations[].placement.editorCaseType": "wire-token",
	"caseOperations[].placement.directSelectionId": "config",
	"caseOperations[].placement.runsPerSelectedCase": "config",
	"caseOperations[].placement.keepTargetId": "config",
	"caseOperations[].placement.noImplicitUpdate": "config",
	"caseOperations[].placement.emptyIndex": "config",
	"caseOperations[].placement.rawRename": "config",
	"caseOperations[].placement.noRenameGuard": "config",
	"caseOperations[].placement.renameRequiresPresentAnswer": "config",
	"caseOperations[].placement.renameIndex": "config",
	"caseOperations[].placement.nativeOwnerUpdate.position": "config",
	"caseOperations[].placement.nativeOwnerUpdate.raw": "config",
	"caseOperations[].placement.nativeOwnerUpdate.guarded": "config",
	"caseOperations[].placement.nativeOwnerUpdate.requiresPresentAnswer":
		"config",
	"caseOperations[].placement.noRetypeKeyGuard": "config",
	"caseOperations[].placement.keepRetypeKeyGuard": "config",
	"caseOperations[].placement.retypeIndex": "config",
	"caseOperations[].placement.keyedCaseOrigin.caseType": "wire-token",
	"caseOperations[].placement.keyedCaseOrigin.prefix": "wire-token",
	"caseOperations[].placement.keyedCaseOrigin.newNamespace": "config",
	"caseOperations[].placement.keyedCaseOrigin.legacyAnchor.formUuid": "config",
	"caseOperations[].placement.keyedCaseOrigin.legacyAnchor.operationUuid":
		"config",
	"caseOperations[].placement.keyedCaseOrigin.legacyAnchor.caseType":
		"wire-token",
	"caseOperations[].placement.keyedCaseOrigin.legacyScopes[].formUuid":
		"config",
	"caseOperations[].placement.keyedCaseOrigin.legacyScopes[].operationUuid":
		"config",
	"caseOperations[].placement.keyedCaseOrigin.legacyScopes[].caseType":
		"wire-token",
	"caseOperations[].placement.blankModifier": "config",
	"caseOperations[].placement.createScalars.omitOwner": "config",
	"caseOperations[].placement.createScalars.rawName": "config",
	"caseOperations[].placement.createScalars.nameFromTrimmedAnswer": "config",
	"caseOperations[].placement.createScalars.rawOwner": "config",
	"caseOperations[].placement.createScalars.noTextGuard": "config",
	// An advanced action's tag is the element name HQ writes its block at
	// (`case_<tag>`); `row` is a flag.
	"caseOperations[].placement.tag": "wire-token",
	"caseOperations[].placement.row": "config",
	"ownClosePlacement.kind": "discriminator",
	"ownClosePlacement.path": "wire-token",
	icon: "media",
	audioLabel: "media",
	mediaByLanguage: "media",
	mediaByFormerCode: "media",
	"sharedMediaInAllLanguages.icon": "config",
	"sharedMediaInAllLanguages.audioLabel": "config",
	// A badge's kind selects text or a calculation; its text is display text
	// with its own translation unit. The calculation is the `form_badge` slot.
	"badge.kind": "discriminator",
	"badge.text": "display-text",
};

export const NON_REFERENCE_MODULE_PATHS: Readonly<
	Record<string, NonReferenceReason>
> = {
	"formsFromMenu.entryPoints[].entryPoint.uuid": "identity",
	"formsFromMenu.entryPoints[].entryPoint.id": "declaration",
	uuid: "identity",
	"entryPoint.uuid": "identity",
	"entryPoint.id": "declaration",
	"caseListEntryPoint.uuid": "identity",
	"caseListEntryPoint.id": "declaration",
	id: "declaration",
	name: "display-text",
	hiddenFromMenu: "config",
	formsInMenuAbove: "config",
	menuLayout: "config",
	// The kind a publish recorded: one literal, written only by holds.
	heldKind: "config",
	"parentCaseLink.identifier": "wire-token",
	// A list that goes on by itself when it holds one row: a flag.
	autoSelectSingle: "config",
	searchResultsName: "declaration",
	purpose: "display-text",
	icon: "media",
	audioLabel: "media",
	mediaByLanguage: "media",
	mediaByFormerCode: "media",
	"sharedMediaInAllLanguages.icon": "config",
	"sharedMediaInAllLanguages.audioLabel": "config",
	// A badge's kind selects text or a calculation; its text is display text
	// with its own translation unit. The calculation is the `module_badge` slot.
	"badge.kind": "discriminator",
	"badge.text": "display-text",
	// The case list menu entry: its label is plain display text (the
	// module's name when absent), its icon and spoken label media.
	"caseListMenuItem.label": "display-text",
	"caseListMenuItem.icon": "media",
	"caseListMenuItem.audioLabel": "media",
	"caseListMenuItem.mediaByLanguage": "media",
	"caseListMenuItem.mediaByFormerCode": "media",
	"caseListMenuItem.sharedMediaInAllLanguages.icon": "config",
	"caseListMenuItem.sharedMediaInAllLanguages.audioLabel": "config",
	// The case list registration form: `kind` selects when the list offers
	// it, `label` is the Register action's text, its icon and spoken label
	// are media, `afterSubmit` is where a worker goes after registering, and
	// `formUuid` is the `module_case_list_registration_form` reference slot.
	"caseListRegistrationForm.kind": "discriminator",
	"caseListRegistrationForm.target.kind": "discriminator",
	"caseListRegistrationForm.showWhen.kind": "discriminator",
	"caseListRegistrationForm.label": "display-text",
	"caseListRegistrationForm.icon": "media",
	"caseListRegistrationForm.audioLabel": "media",
	"caseListRegistrationForm.mediaByLanguage": "media",
	"caseListRegistrationForm.mediaByFormerCode": "media",
	"caseListRegistrationForm.sharedMediaInAllLanguages.icon": "config",
	"caseListRegistrationForm.sharedMediaInAllLanguages.audioLabel": "config",
	"caseListRegistrationForm.afterSubmit": "config",
	// A saved Register block kept for its files while the action itself is
	// suppressed. `modules.ts::dormantRegistrationMedia` reads the block only
	// while its form exists, so a removed form leaves it inert and no edit
	// follows the form's UUID; its return is a closed enum and its files are
	// media.
	"dormantRegistrationMedia.formUuid": "config",
	"dormantRegistrationMedia.postSubmit": "config",
	"dormantRegistrationMedia.filesByCode": "media",
	// The two Results/Details sequences are lists of column uuids — identity,
	// not a reference a rename or a case-type retirement would follow.
	"caseListConfig.listColumnOrder[]": "identity",
	"caseListConfig.detailColumnOrder[]": "identity",
	"caseListConfig.selection.kind": "discriminator",
	"caseListConfig.selection.maximum": "config",
	"caseListConfig.selection.autoSelect": "config",
	"caseListConfig.emptyText": "display-text",
	"caseListConfig.selectButtonText": "display-text",
	"caseListConfig.optimizations": "config",
	"caseListConfig.deviceLookup.action": "wire-token",
	"caseListConfig.deviceLookup.automatic": "config",
	"caseListConfig.deviceLookup.evaluateExtras": "config",
	"caseListConfig.deviceLookup.evaluationControls[].before": "config",
	"caseListConfig.deviceLookup.evaluationControls[].value": "wire-token",
	// Computed extras are fixed arithmetic or reads of the signed worker's
	// name and ID. They do not name authored properties.
	"caseListConfig.deviceLookup.extras[].expression.kind": "discriminator",
	"caseListConfig.deviceLookup.extras[].expression.op": "discriminator",
	"caseListConfig.deviceLookup.extras[].expression.left.kind": "discriminator",
	"caseListConfig.deviceLookup.extras[].expression.left.term.kind":
		"discriminator",
	"caseListConfig.deviceLookup.extras[].expression.left.term.value":
		"data-literal",
	"caseListConfig.deviceLookup.extras[].expression.right.kind": "discriminator",
	"caseListConfig.deviceLookup.extras[].expression.right.term.kind":
		"discriminator",
	"caseListConfig.deviceLookup.extras[].expression.right.term.value":
		"data-literal",
	"caseListConfig.deviceLookup.extras[].expression.term.kind": "discriminator",
	"caseListConfig.deviceLookup.extras[].expression.term.field": "wire-token",
	"caseListConfig.deviceLookup.extras[].compactSum": "wire-token",
	"caseListConfig.deviceLookup.extras[].savedSpelling": "wire-token",
	"caseListConfig.deviceLookup.extras[].shadowedText": "wire-token",
	"caseListConfig.deviceLookup.extras[].legacyText": "wire-token",
	"caseListConfig.deviceLookup.extras[].legacyLiteral": "config",
	"caseListConfig.deviceLookup.extras[].uuid": "identity",
	"caseListConfig.deviceLookup.extras[].name": "wire-token",
	"caseListConfig.deviceLookup.extras[].value": "data-literal",
	"caseListConfig.deviceLookup.icon": "media",
	"caseListConfig.deviceLookup.label": "display-text",
	"caseListConfig.deviceLookup.responses[]": "wire-token",
	"caseListConfig.deviceLookup.resultHeading": "display-text",
	"caseListConfig.deviceLookup.resultKeyAffixes.prefix": "data-literal",
	"caseListConfig.deviceLookup.resultKeyAffixes.suffix": "data-literal",
	"caseListConfig.columns[].loadBehavior": "config",
	"caseListConfig.columns[].uuid": "identity",
	"caseListConfig.columns[].kind": "discriminator",
	"caseListConfig.columns[].readFrom": "discriminator",
	"caseListConfig.columns[].showOwner": "config",
	"caseListConfig.columns[].header": "display-text",
	"caseListConfig.columns[].searchResultCalculation.searchOnly": "config",
	"caseListConfig.columns[].searchResultDetail.onList": "config",
	"caseListConfig.columns[].searchResultDetail.unboundInputName": "config",
	"caseListConfig.columns[].searchResultDetail.explicitString": "config",
	"caseListConfig.columns[].searchResultDetail.prefix": "display-text",
	"caseListConfig.columns[].searchResultDetail.suffix": "display-text",
	"caseListConfig.columns[].searchResultDetail.text": "display-text",
	// Display text, but NOT a translation unit: a link cell is emitted as
	// `<template form="markdown">`, and CommCare HQ builds locale variables
	// only for its `Enum` format subclasses, so an HQ-imported app has
	// nowhere to carry a translated label. See `linkColumnSchema`.
	"caseListConfig.columns[].linkText": "display-text",
	"caseListConfig.columns[].pattern": "config",
	"caseListConfig.columns[].sort.direction": "config",
	"caseListConfig.columns[].sort.priority": "config",
	"caseListConfig.columns[].sort.blanks": "config",
	"caseListConfig.columns[].sort.comparator": "config",
	"caseListConfig.columns[].sort.menuPosition": "config",
	"caseListConfig.columns[].sort.savedFieldSort.direction": "config",
	"caseListConfig.columns[].sort.savedFieldSort.priority": "config",
	"caseListConfig.columns[].sort.savedFieldSort.blanks": "config",
	"caseListConfig.columns[].sort.savedFieldSort.comparator": "config",
	// The name a hidden column's sort rule gives it in Sort by.
	"caseListConfig.columns[].sort.label": "display-text",
	// An independent default-order calculation: its expression is the
	// `case_list_sort_expression` reference slot; the rest is its identity,
	// its place and comparison in the order, and its Sort by name.
	"caseListConfig.calculatedSorts[].uuid": "identity",
	"caseListConfig.calculatedSorts[].priority": "config",
	"caseListConfig.calculatedSorts[].direction": "config",
	"caseListConfig.calculatedSorts[].blanks": "config",
	"caseListConfig.calculatedSorts[].comparator": "config",
	"caseListConfig.calculatedSorts[].label": "display-text",
	"caseListConfig.calculatedSorts[].inactiveLabel": "display-text",
	"caseListConfig.calculatedSorts[].savedLabelTexts.source": "display-text",
	"caseListConfig.calculatedSorts[].savedLabelTexts.texts": "display-text",
	"caseListConfig.savedNamedTileSortRows[]": "identity",
	// A Details tab: its identity, its title (a translation unit of its own),
	// and the column uuids it starts at and orders by, which are identity
	// like the two display sequences. Its condition, row source and child
	// types are reference slots.
	"caseListConfig.detailTabs[].uuid": "identity",
	"caseListConfig.detailTabs[].title": "display-text",
	"caseListConfig.detailTabs[].startColumnUuid": "identity",
	"caseListConfig.detailTabs[].orderFields[]": "identity",
	"caseListConfig.detailTabs[].rowSource.kind": "discriminator",
	// The Details tile's cells and the named Results positions, each keyed
	// by a column uuid or naming one; their geometry is closed config.
	"caseListConfig.detailTile.cells": "config",
	"caseListConfig.tile.namedSlots": "identity",
	"caseListConfig.tile.rawSlots[]": "config",
	"caseListConfig.tile.alternatePropertyColumns[]": "identity",
	// Which source shows the selected case above a form and whether it
	// expands; its menu and its line are reference slots.
	"caseListConfig.contextAboveForm.kind": "discriminator",
	"caseListConfig.contextAboveForm.expandDetails": "config",
	// A table or place field shown as HQ's direct property field, and a
	// placed cell only Android draws.
	"caseListConfig.columns[].rowField": "config",
	"caseListConfig.columns[].inlineResultProperty": "config",
	"caseListConfig.columns[].separateSortGroup": "config",
	"caseListConfig.columns[].tile.androidOnly": "config",
	"caseListConfig.columns[].visibleInList": "config",
	"caseListConfig.columns[].visibleInDetail": "config",
	"caseListConfig.columns[].notOnList": "config",
	// Tile placement and presentation. Every slot is `config`: the four
	// coordinates are geometry and the five presentation slots are closed
	// enumerations or booleans, so none of them can carry a reference, a
	// case property, or authored prose a rename would need to follow.
	"caseListConfig.tile.persistOnForms": "config",
	// The grouping connection name is a CommCare case-INDEX identifier,
	// written straight into the emitted `string(./index/<id>)` path step.
	// It is wire vocabulary rather than a blueprint-entity reference:
	// Nova models the case graph through `parent_type` plus free
	// identifiers, so there is no entity here whose rename this slot
	// would have to follow — the same reason
	// `caseOperations[].links[].identifier` is a wire token.
	"caseListConfig.tile.grouping.identifier": "wire-token",
	"caseListConfig.tile.grouping.key": "config",
	"caseListConfig.tile.grouping.test": "config",
	"caseListConfig.tile.grouping.predicates": "config",
	"caseListConfig.tile.grouping.headerRows": "config",
	"caseListConfig.lookupHeadingSources.source": "display-text",
	"caseListConfig.lookupHeadingSources.texts": "display-text",
	"caseListConfig.columns[].tile.x": "config",
	"caseListConfig.columns[].tile.y": "config",
	"caseListConfig.columns[].tile.width": "config",
	"caseListConfig.columns[].tile.height": "config",
	"caseListConfig.columns[].tile.horizontalAlign": "config",
	"caseListConfig.columns[].tile.verticalAlign": "config",
	"caseListConfig.columns[].tile.fontSize": "config",
	"caseListConfig.columns[].tile.showBorder": "config",
	"caseListConfig.columns[].tile.showShading": "config",
	"caseListConfig.columns[].showAs": "config",
	"caseListConfig.columns[].showChoice": "config",
	"caseListConfig.columns[].behavior": "config",
	"caseListConfig.columns[].afterDays": "config",
	"caseListConfig.columns[].period": "config",
	"caseListConfig.columns[].layer": "config",
	"caseListConfig.columns[].texts[].uuid": "identity",
	"caseListConfig.columns[].texts[].label": "display-text",
	"caseListConfig.columns[].mapping[].uuid": "identity",
	"caseListConfig.columns[].mapping[].match": "config",
	"caseListConfig.columns[].mapping[].altText": "display-text",
	"caseListConfig.columns[].mapping[].value": "data-literal",
	"caseListConfig.columns[].mapping[].label": "display-text",
	"caseListConfig.columns[].mapping[].assetId": "media",
	"caseListConfig.columns[].mapping[].filesByCode": "media",
	"caseListConfig.columns[].mapping[].imageOverrides": "media",
	"caseListConfig.columns[].threshold": "config",
	"caseListConfig.columns[].unit": "config",
	"caseListConfig.columns[].display": "discriminator",
	"caseListConfig.columns[].text": "display-text",
	"caseListConfig.searchInputs[].uuid": "identity",
	"caseListConfig.searchInputs[].kind": "discriminator",
	"caseListConfig.searchInputs[].options.labelAsTranslationId": "config",
	"caseListConfig.searchInputs[].matching": "config",
	"caseListConfig.searchInputs[].allowBlank": "config",
	"caseListConfig.searchInputs[].sendAnswer": "config",
	"caseListConfig.searchInputs[].excludeFromRequest": "config",
	"caseListConfig.searchInputs[].savedDefault": "config",
	"caseListConfig.searchInputs[].hidden": "config",
	"caseListConfig.searchInputs[].group": "search-input-connection",
	"caseListConfig.searchInputs[].addressReceiver.kind": "discriminator",
	"caseListConfig.searchInputs[].addressReceiver.source":
		"search-input-connection",
	"caseListConfig.searchInputs[].addressReceiver.topic": "wire-token",
	"caseListConfig.searchInputs[].addressReceiver.selector": "wire-token",
	"caseListConfig.searchInputs[].addressReceiver.parts[]": "wire-token",
	"caseListConfig.searchInputs[].addressReceiver.fields": "wire-token",
	"caseListConfig.searchInputs[].addressReceiver.component": "wire-token",
	"caseListConfig.searchInputs[].addressReceiver.suffix": "wire-token",
	"caseListConfig.searchInputs[].addressReceiver.trailingSpace": "wire-token",
	"caseListConfig.searchInputs[].addressReceiver.subscriptions[].before":
		"wire-token",
	"caseListConfig.searchInputs[].addressReceiver.subscriptions[].event.kind":
		"discriminator",
	"caseListConfig.searchInputs[].addressReceiver.subscriptions[].event.source":
		"search-input-connection",
	"caseListConfig.searchInputs[].addressReceiver.subscriptions[].event.otherSources[]":
		"search-input-connection",
	"caseListConfig.searchInputs[].addressReceiver.subscriptions[].event.eventName":
		"wire-token",
	"caseListConfig.searchInputs[].addressReceiver.subscriptions[].event.namespace":
		"wire-token",
	"caseListConfig.searchInputs[].addressReceiver.subscriptions[].event.name":
		"wire-token",
	"caseListConfig.searchInputGroups[].uuid": "identity",
	"caseListConfig.searchInputGroups[].label": "display-text",
	"caseListConfig.searchInputGroups[].hint": "display-text",
	"caseListConfig.searchInputGroups[].labelFallbacks": "display-text",
	"caseListConfig.searchInputGroups[].hintFallbacks": "display-text",
	"caseListConfig.searchInputGroups[].sharedHeadingKey": "config",
	"caseListConfig.searchInputGroups[].savedGroupKey": "wire-token",
	"caseListConfig.searchInputGroups[].savedLabelKey": "wire-token",
	"caseListConfig.searchInputs[].savedGroupKey": "wire-token",
	"caseListConfig.searchInputGroups[].afterInput": "search-input-connection",
	"caseListConfig.searchInputGroups[].validationCaptionInput":
		"search-input-connection",
	"caseListConfig.searchInputGroups[].sharedLabelWith":
		"search-input-connection",
	"caseListConfig.searchFilters[].uuid": "identity",
	"caseSearchConfig.relatedRecords": "config",
	"caseListConfig.searchFilters[].target.kind": "discriminator",
	// A date range sent under its request key alone, and the key a Search
	// request sends the value under: a flag and a CommCare request name.
	"caseListConfig.searchFilters[].target.literalRangeOnly": "config",
	"caseListConfig.searchFilters[].target.requestKey": "wire-token",
	"caseListConfig.searchFilters[].target.attribute": "config",
	"caseListConfig.searchFilters[].target.identifier": "config",
	"caseListConfig.searchFilters[].target.ancestors[].identifier": "config",
	"caseListConfig.searchInputs[].name": "declaration",
	"caseListConfig.searchInputs[].label": "display-text",
	"caseListConfig.searchInputs[].type": "config",
	"caseListConfig.searchInputs[].mode.kind": "discriminator",
	"caseListConfig.searchInputs[].hint": "display-text",
	"caseListConfig.searchInputs[].required.message": "display-text",
	"caseListConfig.searchInputs[].required.noMessage": "config",
	"caseListConfig.searchInputs[].validation.message": "display-text",
	"caseListConfig.searchInputs[].startingValueInactive": "config",
	"caseListConfig.searchInputs[].validation.keepMessage": "config",
	"caseListConfig.searchInputs[].validation.guardPositions": "config",
	"caseSearchConfig.projectSearch.defaults[].name": "config",
	"caseSearchConfig.projectSearch.defaults[].uuid": "identity",
	"caseSearchConfig.searchActionEnabled": "config",
	"caseListConfig.searchFilters[].target.placement": "config",
	"caseSearchConfig.requestOrder[].comparison": "config",
	"caseSearchConfig.requestOrder[].recordName": "config",
	"caseSearchConfig.requestOrder[].literalKey": "config",
	"caseSearchConfig.requestOrder[].implicitComparison": "config",
	"caseSearchConfig.requestOrder[].implicitDirection": "config",
	"caseSearchConfig.requestOrder[].direction": "config",
	"caseListConfig.searchFilters[].kind": "discriminator",
	"caseListConfig.searchFilters[].order[].comparison": "config",
	"caseListConfig.searchFilters[].order[].recordName": "config",
	"caseListConfig.searchFilters[].order[].implicitComparison": "config",
	"caseListConfig.searchFilters[].order[].implicitDirection": "config",
	"caseListConfig.searchFilters[].order[].literalKey": "config",
	"caseListConfig.searchFilters[].order[].savedComparison": "config",
	"caseListConfig.searchFilters[].order[].savedDirectionSigns": "config",
	"caseListConfig.searchFilters[].order[].savedSuffix": "config",
	"caseListConfig.searchFilters[].order[].direction": "config",
	"caseSearchConfig.workflow": "config",
	"caseSearchConfig.formsReadSearch": "config",
	"caseSearchConfig.inactiveFormsReadSearch": "config",
	"heldInactiveSearchInline.opensSearchFirst": "config",
	"heldInactiveSearchInline.showsDefaultResults": "config",
	"caseSearchConfig.resultRecordTypes": "config",
	"caseSearchConfig.searchOnClear": "config",
	"caseSearchConfig.searchScreenTitle": "display-text",
	"caseSearchConfig.searchScreenSubtitle": "display-text",
};
