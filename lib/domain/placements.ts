// lib/domain/placements.ts
//
// Where CommCare HQ keeps one case change of a form: in the form's Case
// Management settings (a basic slot), in the case actions of a form in an
// advanced menu, or in a Save to Case block in the form. A placement is
// derived on every read from the form's case operations; the shapes here
// are what a held placement stores, the slot an operation
// (`forms.ts::caseOperationSchema`'s `placement`) or a form's own close
// (`Form.ownClosePlacement`) keeps when a published app already has the
// change at that place. No mutation payload, tool schema
// or builder control carries one.

import { z } from "zod";
import { isAuthoredCaseIdPrefix } from "./caseOperationIdentity";
import {
	caseTypeNameSchema,
	XML_ELEMENT_NAME_PATTERN,
} from "./expression/types";
import { uuidSchema } from "./uuid";

/**
 * One element name of a Save to Case path. Every segment is an XML element
 * name, so a segment holding `/` or starting with a digit (which HQ could
 * not address as one element) is refused.
 */
const xmlNameSchema = z.string().regex(XML_ELEMENT_NAME_PATTERN);

/** A slot of the form's Case Management settings. */
export const basicPlacementSchema = z.discriminatedUnion("slot", [
	z.strictObject({
		kind: z.literal("basic"),
		slot: z.literal("own"),
		/** Direct datetime question used by the retained external ID update. */
		externalIdCalendarDayField: uuidSchema.optional(),
	}),
	z.strictObject({ kind: z.literal("basic"), slot: z.literal("usercase") }),
	/** `subcases[index]`, written at `subcase_<index>`: at the data root, or in a
	 *  repeat that holds more than one basic subcase. */
	z.strictObject({
		kind: z.literal("basic"),
		slot: z.literal("subcase"),
		index: z.number().int().nonnegative(),
	}),
	/** The one basic subcase of its repeat, written at the row's `case`. Its
	 *  index in `subcases` reaches no path, so it holds none. */
	z.strictObject({
		kind: z.literal("basic"),
		slot: z.literal("subcase-row"),
	}),
]);
export type BasicPlacement = z.infer<typeof basicPlacementSchema>;

/** A calculated create has no declared type. Its existing key derivation uses
 * the empty declaration, independently of the concrete type the worker saves. */
const keyedCaseDeclaredTypeSchema = z.union([
	caseTypeNameSchema.max(255),
	z.literal(""),
]);

export const keyedCaseScopeSchema = z.strictObject({
	formUuid: uuidSchema,
	operationUuid: uuidSchema,
	caseType: keyedCaseDeclaredTypeSchema,
});
export type KeyedCaseScope = z.infer<typeof keyedCaseScopeSchema>;

/**
 * The tag of an advanced form's load or open action. HQ writes the action's
 * block at `case_<tag>` and its session value at `case_id_<tag>`, so a tag is
 * one XML element name and never holds `/`.
 */
export const advancedTagSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/);

/** A load or an open action of an advanced form's case actions. `row`: the
 *  open action of a repeat that holds fewer than two indexed open actions,
 *  written at the row's `case`. */
export const advancedPlacementSchema = z.strictObject({
	kind: z.literal("advanced"),
	tag: advancedTagSchema,
	row: z.literal(true).optional(),
});
export type AdvancedPlacement = z.infer<typeof advancedPlacementSchema>;

/** A Save to Case block in the form. */
const caseGuardTypesSchema = z.strictObject({
	type: caseTypeNameSchema.max(255).optional(),
	retype: caseTypeNameSchema.max(255).optional(),
	text: caseTypeNameSchema.max(255).optional(),
});

export const saveToCasePlacementSchema = z.strictObject({
	kind: z.literal("save-to-case"),
	/** The `forEach` repeat that determines when the block runs. */
	repeat: uuidSchema.optional(),
	/** An authored group that contains the block within its repeat or form. */
	parent: uuidSchema.optional(),
	/** Element names from its parent group, repeat row or form root to the
	 *  element that carries `vellum:role="SaveToCase"`, every segment. */
	path: z.tuple([xmlNameSchema], xmlNameSchema),
	/** Vellum's saved type label, including a blank dropdown, when the
	 * update or close gets its case type from the target, or when a create's
	 * own type calculation gives another type (HQ's form builder reads the
	 * calculation in place of the label, and neither runtime reads it). */
	editorCaseType: z
		.union([caseTypeNameSchema.max(255), z.literal("")])
		.optional(),
	/** The block reads the ID of an explicit Advanced case selection directly. */
	directSelectionId: z.literal(true).optional(),
	/** A saved block runs in the selected-case repeat even without a link. */
	runsPerSelectedCase: z.literal(true).optional(),
	/** The native block calculates its case ID without checking the saved type label. */
	keepTargetId: z.literal(true).optional(),
	/** A saved link or close block that has no update action. */
	noImplicitUpdate: z.literal(true).optional(),
	/** The form editor kept an index action with no relationship rows. */
	emptyIndex: z.literal(true).optional(),
	/** Form Builder can leave the case block's optional User ID blank. */
	blankModifier: z.literal(true).optional(),
	/** The existing rename sends its untrimmed value to HQ. */
	rawRename: z.literal(true).optional(),
	/** The existing rename does not emit Nova’s text guard. */
	noRenameGuard: z.literal(true).optional(),
	/** The saved rename runs when its source question is present, even when blank. */
	renameRequiresPresentAnswer: z.literal(true).optional(),
	/** Position of the rename among the saved property rows. */
	renameIndex: z.number().int().positive().optional(),
	/** The owner leaf's saved position, calculation spelling and text guard. */
	nativeOwnerUpdate: z
		.strictObject({
			position: z.number().int().nonnegative(),
			raw: z.literal(true).optional(),
			guarded: z.literal(true).optional(),
			requiresPresentAnswer: z.literal(true).optional(),
		})
		.optional(),
	/** An existing type calculation without a guard generated by Nova. */
	noRetypeKeyGuard: z.literal(true).optional(),
	/** A saved guard remains active even if its preceding effects now establish the same type. */
	keepRetypeKeyGuard: z.literal(true).optional(),
	/** The type this emitted guard saves when the main type leaf is skipped. */
	skippedRetypeGuardType: caseTypeNameSchema.max(255).optional(),
	/** The type a saved guard assigns whether or not the main type leaf ran. */
	fixedRetypeGuardType: caseTypeNameSchema.max(255).optional(),
	/** Separately edited guards can assign different literal types. */
	fixedGuardTypes: caseGuardTypesSchema.optional(),
	/** A separately edited guard can assign its own type on the skipped branch. */
	skippedGuardTypes: caseGuardTypesSchema.optional(),
	/** Position of the type update among the saved property rows. */
	retypeIndex: z.number().int().nonnegative().optional(),
	/** The saved namespace connects separate keyed blocks to the same case. */
	keyedCaseOrigin: z
		.strictObject({
			caseType: keyedCaseDeclaredTypeSchema,
			prefix: z.string().refine(isAuthoredCaseIdPrefix),
			/** An HQ edit assigned this block a different case key. */
			newNamespace: z.literal(true).optional(),
			/** Per-block Preview IDs that may have been saved before the group was read. */
			legacyScopes: z.array(keyedCaseScopeSchema).min(1).optional(),
			/** The first published block when it held this namespace alone. */
			legacyAnchor: keyedCaseScopeSchema.optional(),
		})
		.optional(),
	/** The native create can calculate its scalar leaves without Nova's wrappers. */
	createScalars: z
		.strictObject({
			nameFromTrimmedAnswer: z.literal(true).optional(),
			rawName: z.literal(true).optional(),
			rawOwner: z.literal(true).optional(),
			/** Without an owner leaf, Core falls back to the case block's user. */
			omitOwner: z.literal(true).optional(),
			noTextGuard: z.literal(true).optional(),
		})
		.optional(),
});
export type SaveToCasePlacement = z.infer<typeof saveToCasePlacementSchema>;

export const casePlacementSchema = z.union([
	basicPlacementSchema,
	advancedPlacementSchema,
	saveToCasePlacementSchema,
]);
export type CasePlacement = z.infer<typeof casePlacementSchema>;

/**
 * Whether two placements are one place. It compares the fields each kind
 * holds, never a serialization, because a placement a document stores and one
 * the planner builds need not write their keys in one order.
 */
export function sameCasePlacement(a: CasePlacement, b: CasePlacement): boolean {
	switch (a.kind) {
		case "basic":
			if (b.kind !== "basic" || a.slot !== b.slot) return false;
			if (a.slot === "own" && b.slot === "own")
				return a.externalIdCalendarDayField === b.externalIdCalendarDayField;
			if (a.slot === "subcase" && b.slot === "subcase")
				return a.index === b.index;
			return true;
		case "advanced":
			return (
				b.kind === "advanced" &&
				a.tag === b.tag &&
				(a.row === true) === (b.row === true)
			);
		case "save-to-case":
			return (
				b.kind === "save-to-case" &&
				a.repeat === b.repeat &&
				a.parent === b.parent &&
				a.editorCaseType === b.editorCaseType &&
				a.directSelectionId === b.directSelectionId &&
				a.runsPerSelectedCase === b.runsPerSelectedCase &&
				a.keepTargetId === b.keepTargetId &&
				a.noImplicitUpdate === b.noImplicitUpdate &&
				a.emptyIndex === b.emptyIndex &&
				a.rawRename === b.rawRename &&
				a.noRenameGuard === b.noRenameGuard &&
				a.renameRequiresPresentAnswer === b.renameRequiresPresentAnswer &&
				a.renameIndex === b.renameIndex &&
				a.nativeOwnerUpdate?.position === b.nativeOwnerUpdate?.position &&
				a.nativeOwnerUpdate?.raw === b.nativeOwnerUpdate?.raw &&
				a.nativeOwnerUpdate?.guarded === b.nativeOwnerUpdate?.guarded &&
				a.nativeOwnerUpdate?.requiresPresentAnswer ===
					b.nativeOwnerUpdate?.requiresPresentAnswer &&
				a.noRetypeKeyGuard === b.noRetypeKeyGuard &&
				a.keepRetypeKeyGuard === b.keepRetypeKeyGuard &&
				a.skippedRetypeGuardType === b.skippedRetypeGuardType &&
				a.fixedRetypeGuardType === b.fixedRetypeGuardType &&
				a.fixedGuardTypes?.type === b.fixedGuardTypes?.type &&
				a.fixedGuardTypes?.retype === b.fixedGuardTypes?.retype &&
				a.fixedGuardTypes?.text === b.fixedGuardTypes?.text &&
				a.skippedGuardTypes?.type === b.skippedGuardTypes?.type &&
				a.skippedGuardTypes?.retype === b.skippedGuardTypes?.retype &&
				a.skippedGuardTypes?.text === b.skippedGuardTypes?.text &&
				a.retypeIndex === b.retypeIndex &&
				a.keyedCaseOrigin?.prefix === b.keyedCaseOrigin?.prefix &&
				a.keyedCaseOrigin?.caseType === b.keyedCaseOrigin?.caseType &&
				a.keyedCaseOrigin?.newNamespace === b.keyedCaseOrigin?.newNamespace &&
				a.keyedCaseOrigin?.legacyAnchor?.formUuid ===
					b.keyedCaseOrigin?.legacyAnchor?.formUuid &&
				a.keyedCaseOrigin?.legacyAnchor?.operationUuid ===
					b.keyedCaseOrigin?.legacyAnchor?.operationUuid &&
				a.keyedCaseOrigin?.legacyAnchor?.caseType ===
					b.keyedCaseOrigin?.legacyAnchor?.caseType &&
				(a.keyedCaseOrigin?.legacyScopes ?? []).length ===
					(b.keyedCaseOrigin?.legacyScopes ?? []).length &&
				(a.keyedCaseOrigin?.legacyScopes ?? []).every((scope, index) => {
					const other = b.keyedCaseOrigin?.legacyScopes?.[index];
					return (
						scope.formUuid === other?.formUuid &&
						scope.operationUuid === other?.operationUuid &&
						scope.caseType === other?.caseType
					);
				}) &&
				a.createScalars?.nameFromTrimmedAnswer ===
					b.createScalars?.nameFromTrimmedAnswer &&
				a.createScalars?.rawName === b.createScalars?.rawName &&
				a.blankModifier === b.blankModifier &&
				a.createScalars?.rawOwner === b.createScalars?.rawOwner &&
				a.createScalars?.omitOwner === b.createScalars?.omitOwner &&
				a.createScalars?.noTextGuard === b.createScalars?.noTextGuard &&
				a.path.length === b.path.length &&
				a.path.every((segment, i) => segment === b.path[i])
			);
	}
}

/** The own close runs once per form, at the root (a close in a repeat is the
 *  cutover's blocker `own-close-in-repeat`), so its block holds no `repeat`. */
export const ownClosePlacementSchema = saveToCasePlacementSchema.omit({
	repeat: true,
	editorCaseType: true,
	directSelectionId: true,
	runsPerSelectedCase: true,
	keepTargetId: true,
	noImplicitUpdate: true,
	emptyIndex: true,
	blankModifier: true,
	rawRename: true,
	noRenameGuard: true,
	renameRequiresPresentAnswer: true,
	renameIndex: true,
	nativeOwnerUpdate: true,
	noRetypeKeyGuard: true,
	keepRetypeKeyGuard: true,
	skippedRetypeGuardType: true,
	fixedRetypeGuardType: true,
	fixedGuardTypes: true,
	skippedGuardTypes: true,
	retypeIndex: true,
	keyedCaseOrigin: true,
	createScalars: true,
});
export type OwnClosePlacement = z.infer<typeof ownClosePlacementSchema>;

/**
 * Why a case change can no longer stay where it is held, or cannot take a
 * place it would otherwise take. Each reason's sentence is
 * `placementCopy.ts::placementIneligibilitySentence`.
 */
export const PLACEMENT_INELIGIBILITY_REASONS = [
	"module-advanced",
	"module-basic",
	"several-cases",
	"value-computed",
	"value-label",
	"value-in-repeat",
	"value-wrong-repeat",
	"name-repeat",
	"write-condition",
	"basic-property-name",
	"reserved-property-name",
	"links",
	"subcase-link",
	"own-not-basic",
	"subcase-type",
	"keyed-id",
	"condition-shape",
	"condition-question-kind",
	"condition-question-repeat",
	"condition-apostrophe",
	"condition-quote-boundary",
	"condition-not-a-choice",
	"case-changed-before-create",
	"subcase-index",
	"subcase-nesting",
	"only-if-changed",
	"via",
	"scope",
	"block-shape",
	"no-close",
	"value-not-a-question",
	"condition-not-stateable",
	"via-on-indexed-load",
	"owner",
	"retype",
	"link-target",
	"link-renamed-load",
	"repeat-shared",
	"type-not-a-menu",
	"keyed",
	"appended-name-taken",
	"worker-property-name",
	"carried-create",
] as const;
export type PlacementIneligibilityReason =
	(typeof PLACEMENT_INELIGIBILITY_REASONS)[number];

/**
 * Why an operation of an advanced form cannot take a load or an open action
 * and takes Save to Case instead: the reasons
 * `advancedPlacement.ts::loadIneligibility` and `openActionIneligibility`
 * return. `scope` is a subject no load or open action takes, or one that
 * runs in a repeat where a load runs once; `case-changed-before-create`, a
 * new case another change updates or closes, whose open action HQ's build
 * writes after that change.
 */
export const ADVANCED_INELIGIBILITY_REASONS = [
	"scope",
	"case-changed-before-create",
	"value-not-a-question",
	"write-condition",
	"reserved-property-name",
	"condition-not-stateable",
	"name-repeat",
	"via-on-indexed-load",
	"owner",
	"retype",
	"link-target",
	"link-renamed-load",
	"repeat-shared",
	"type-not-a-menu",
	"keyed",
	"worker-property-name",
] as const satisfies readonly PlacementIneligibilityReason[];
export type AdvancedIneligibility =
	(typeof ADVANCED_INELIGIBILITY_REASONS)[number];

export interface PlacementIneligibility {
	readonly reason: PlacementIneligibilityReason;
	/** Which condition the reason is about, where it is about one: the form's
	 *  open condition, its close condition, or the operation's own. */
	readonly condition?: "open" | "close" | "operation";
}
