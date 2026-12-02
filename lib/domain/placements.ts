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
	z.strictObject({ kind: z.literal("basic"), slot: z.literal("subcase-row") }),
]);
export type BasicPlacement = z.infer<typeof basicPlacementSchema>;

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
export const saveToCasePlacementSchema = z.strictObject({
	kind: z.literal("save-to-case"),
	/** The `forEach` repeat the block was placed in; absent at the form root. */
	repeat: uuidSchema.optional(),
	/** Element names from that scope (the form root, or the repeat's row) to the
	 *  element that carries `vellum:role="SaveToCase"`, every segment. */
	path: z.tuple([xmlNameSchema], xmlNameSchema),
	/** Vellum's saved case type label when a direct update or close targets a
	 * selected case of a different, proven type. */
	editorCaseType: caseTypeNameSchema.max(255).optional(),
	/** The native create can calculate its scalar leaves without Nova's wrappers. */
	createScalars: z
		.strictObject({
			rawName: z.literal(true).optional(),
			rawOwner: z.literal(true).optional(),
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
			return (
				a.slot !== "subcase" || (b.slot === "subcase" && a.index === b.index)
			);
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
				a.editorCaseType === b.editorCaseType &&
				a.createScalars?.rawName === b.createScalars?.rawName &&
				a.createScalars?.rawOwner === b.createScalars?.rawOwner &&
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
