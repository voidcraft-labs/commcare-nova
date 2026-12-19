// lib/domain/forms.ts

import { z } from "zod";
import { iconRefSchema } from "./builtinIcons";
import {
	authoredCasePropertyNameSchema,
	caseWritePropertyNameSchema,
} from "./casePropertyName";
import { formEntryPointSchema } from "./entryPoints";
import {
	conditionSchema,
	datumRefKey,
	type Expression,
	formLinkDatumNameSchema,
	formLogicSchema,
	itextUnitSchema,
	type RelationStep,
	relationStepSchema,
	valueSchema,
} from "./expression/types";
import { formRootNameSchema } from "./formAnswerRoot";
import {
	computedEntryValueSchema,
	formCaseSelectionSchema,
	sharedFormSchema,
} from "./formEntryCases";
import { firstModuleListingForm } from "./formMembership";
import { menuBadgeSchema } from "./menuBadge";
import { mediaAssetIdSchema } from "./multimedia";
import {
	formerNavigationMediaSchema,
	navigationMediaSchema,
	sharedNavigationMediaSchema,
} from "./navigationMedia";
import {
	advancedTagSchema,
	type CasePlacement,
	casePlacementSchema,
	ownClosePlacementSchema,
} from "./placements";
import { ownRecordSchema } from "./records";
import { type Uuid, uuidSchema } from "./uuid";
import { XML_NCNAME_PATTERN } from "./xmlName";

/** One physical form text, even when several question or choice slots use it:
 *  the slot that carries it and every other slot that shares it. */
export const behaviorTextSchema = z.strictObject({
	carrier: itextUnitSchema,
	alsoUsedBy: z.array(itextUnitSchema).min(1).optional(),
});
export type BehaviorText = z.infer<typeof behaviorTextSchema>;
export const formBehaviorRoleNames = {
	automaticSubmissionText: "Automatic submission",
	skipAutomaticSyncText: "Skip automatic sync",
	validateChangedAnswersText: "Check changed answers",
	activityKeyText: "Activity notice key",
	activityTitleText: "Activity notice record title",
	activityWindowText: "Activity notice window",
	savedFormDescriptorText: "Saved form label",
} as const;
export type FormBehaviorRole = keyof typeof formBehaviorRoleNames;
export type FormBehaviorTexts = Partial<Record<FormBehaviorRole, BehaviorText>>;
export const formBehaviorRoles = Object.keys(
	formBehaviorRoleNames,
) as FormBehaviorRole[];
export function formBehaviorTextsOf(
	form: FormBehaviorTexts,
): FormBehaviorTexts {
	const texts: FormBehaviorTexts = {};
	for (const role of formBehaviorRoles)
		if (form[role]) texts[role] = form[role];
	return texts;
}
export function behaviorTextUnits(
	text: BehaviorText,
): readonly z.infer<typeof itextUnitSchema>[] {
	return [text.carrier, ...(text.alsoUsedBy ?? [])];
}

export const FORM_TYPES = [
	"registration",
	"followup",
	"close",
	"survey",
] as const;
export type FormType = (typeof FORM_TYPES)[number];

/**
 * Person-facing display label per form type — the single source the builder's
 * add-form menu (the chooser) and the created form's default name both read, so
 * the label a user picks is the name they get. Mirrors `formTypeIcons`: form
 * types are a domain concept, so their display vocabulary lives here.
 */
export const formTypeLabels: Record<FormType, string> = {
	registration: "Registration",
	followup: "Follow-up",
	close: "Close",
	survey: "Survey",
};

export const CASE_FORM_TYPES: ReadonlySet<FormType> = new Set([
	"registration",
	"followup",
	"close",
]);

export const CASE_LOADING_FORM_TYPES: ReadonlySet<FormType> = new Set([
	"followup",
	"close",
]);

/**
 * Whether a module's running-app navigation is "case-first" — entering it
 * shows the case list (then, when more than one form, a form menu) instead
 * of a form list.
 *
 * Mirrors CommCare's runtime exactly (`commcare-core`
 * `CommCareSession.getDataNeededByAllEntries`): the case selection is
 * hoisted ahead of the form choice only when EVERY form in the module needs
 * the same `case_id` datum — i.e. every form is case-loading
 * (followup/close). A registration form needs a fresh `case_id_new_*` datum
 * and a survey form needs none, so either one breaks the shared datum and
 * the module becomes forms-first (the worker picks the form, then its case).
 * A module with no case type or no forms is never case-first.
 */
export function isCaseFirstModule(
	formTypes: readonly FormType[],
	hasCaseType: boolean,
): boolean {
	return (
		hasCaseType &&
		formTypes.length > 0 &&
		formTypes.every((t) => CASE_LOADING_FORM_TYPES.has(t))
	);
}

export const POST_SUBMIT_DESTINATIONS = [
	"app_home",
	"firstMenu",
	"module",
	"parentMenu",
	"previous",
] as const;
export type PostSubmitDestination = (typeof POST_SUBMIT_DESTINATIONS)[number];

/**
 * The one stored and machine-authored navigation vocabulary:
 *   "app_home"   → App home (Android's home screen; in Web Apps the app's first screen)
 *   "firstMenu"  → the app's first menu, which lists its modules
 *   "module"     → this module's first screen (case list or form list)
 *   "parentMenu" → the parent module's menu, with its selection kept
 *   "previous"   → the screen before the form (the preceding selection or task)
 */
export interface PostSubmitMenuShape {
	/** The menu's forms read the search (`moduleFormsReadSearch`). */
	readonly formsReadSearch?: boolean;
	/** The module selects several cases. */
	readonly multiSelect?: boolean;
	/** The module's parent selects several cases. */
	readonly parentMultiSelect?: boolean;
	/** The module itself is off the menu (`hiddenFromMenu`). */
	readonly offTheMenu?: boolean;
	/** The module shows its forms in the menu above (`formsInMenuAbove`). */
	readonly formsInMenuAbove?: boolean;
	/** The module's forms list on the app's first menu: it shows its forms
	 *  above and is top-level, or sits under a parent that shows its forms
	 *  above too (`menuScreens.ts::menuScreenOf`). */
	readonly formsOnFirstMenu?: boolean;
	/** The module keeps its screen under a top-level menu that shows its
	 *  forms above, and every form of every menu that shows its forms above
	 *  opens one chosen case (`menuScreens.ts::firstMenuOpensOneCase`), which
	 *  HQ's frame to the module's screen opens with. */
	readonly opensWithFirstMenuCase?: boolean;
}

/**
 * Form-type-aware default for `postSubmit` when the slot is absent.
 * Registration and survey go home. A case-loading form (followup, close)
 * takes the first destination its module offers of `previous`, `module`,
 * `firstMenu` (`postSubmit.ts::postSubmitDestinationsOffered`): the screen
 * before the form, unless the module's forms read the search, selects several
 * cases, sits under a parent that does, is off the menu, or lists its forms
 * on the app's first menu; then the module's first screen, unless its parent
 * selects several cases, it is off the menu, it shows its forms in the menu
 * above, or it opens through the first menu with the case every form listed
 * there opens; and otherwise the app's first menu, which is always offered.
 */
export function defaultPostSubmit(
	formType: FormType,
	shape: PostSubmitMenuShape = {},
): PostSubmitDestination {
	if (!CASE_LOADING_FORM_TYPES.has(formType)) return "app_home";
	const parentOrSelfWithholds =
		shape.parentMultiSelect === true || shape.offTheMenu === true;
	if (
		!parentOrSelfWithholds &&
		shape.multiSelect !== true &&
		shape.formsReadSearch !== true &&
		shape.formsOnFirstMenu !== true
	) {
		return "previous";
	}
	return parentOrSelfWithholds ||
		shape.formsInMenuAbove === true ||
		shape.opensWithFirstMenuCase === true
		? "firstMenu"
		: "module";
}

const formLinkDatumSchema = z.strictObject({
	name: formLinkDatumNameSchema,
	xpath: formLogicSchema,
});

export type { FormLinkDatumName } from "./expression/types";
export type FormLinkDatum = z.infer<typeof formLinkDatumSchema>;

/**
 * Each datum name once. HQ keys manual datums by name in a dict and would
 * silently keep the last; Nova refuses the duplicate at the boundary so the
 * emitted frame is the authored frame. Shared by the link schema and the
 * link patch schema so the rule lives in one place.
 */
export function uniqueFormLinkDatumNames(
	datums: readonly FormLinkDatum[] | null | undefined,
	ctx: z.RefinementCtx,
	path: readonly (string | number)[] = ["datums"],
): void {
	const seen = new Set<string>();
	for (const [index, datum] of (datums ?? []).entries()) {
		const key = datumRefKey(datum.name);
		if (seen.has(key)) {
			ctx.addIssue({
				code: "custom",
				path: [...path, index, "name"],
				message:
					"This selected record is listed twice on the link. Include each selected record once.",
			});
		}
		seen.add(key);
	}
}

export const formLinkTargetSchema = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("form"),
		moduleUuid: uuidSchema,
		formUuid: uuidSchema,
	}),
	z.strictObject({
		type: z.literal("module"),
		moduleUuid: uuidSchema,
	}),
	/** Start this form again: the source form, in its own menu, wherever the
	 *  form is. A `form` target naming the source form is refused
	 *  (`FORM_LINK_SELF_REFERENCE`), so this is the one spelling. */
	z.strictObject({ type: z.literal("this-form") }),
]);

/**
 * The bare link object, before the datum-uniqueness refinement. The mutation
 * layer builds the link PATCH from this shape (`clearablePartialPatch` needs
 * a plain object schema); everything else uses `formLinkSchema`.
 */
export const formLinkObjectSchema = z.strictObject({
	/** Immutable identity: every editor, mutation anchor, and finding
	 *  addresses the link by it. */
	uuid: uuidSchema,
	/** An absent condition runs the destination every time, unless a carried
	 *  case is not on the device. Blank authored text clears it. */
	condition: formLogicSchema.optional(),
	target: formLinkTargetSchema,
	/**
	 * Explicit session values for the target. Absent means CommCare
	 * matches the target's datums against this form's own session
	 * (HQ's `_get_datums_matched_to_source`); present means the link
	 * names every selection datum the target needs. `[]` is not a state:
	 * it would be a second spelling of "match automatically".
	 */
	datums: z.array(formLinkDatumSchema).min(1).optional(),
});
export const formLinkSchema = formLinkObjectSchema.superRefine((link, ctx) =>
	uniqueFormLinkDatumNames(link.datums, ctx),
);
export type FormLink = z.infer<typeof formLinkSchema>;
export type FormLinkTarget = FormLink["target"];

/** Where a form goes when no destination that may not run runs. `app_home`
 *  is no value: an absent otherwise is the app home. */
export const OTHERWISE_DESTINATIONS = [
	"firstMenu",
	"module",
	"parentMenu",
	"previous",
] as const satisfies readonly PostSubmitDestination[];
export type OtherwiseDestination = (typeof OTHERWISE_DESTINATIONS)[number];

/**
 * The bare otherwise object, before the datum-uniqueness refinement: a
 * built-in destination, or a link. The mutation layer builds its payload
 * schema from this shape; everything else uses `formOtherwiseSchema`.
 */
export const formOtherwiseObjectSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("destination"),
		destination: z.enum(OTHERWISE_DESTINATIONS),
	}),
	z.strictObject({
		kind: z.literal("link"),
		/** Immutable identity, in the same namespace as the form's links:
		 *  findings and the `form_link_datum_xpath` slot address it by it. */
		uuid: uuidSchema,
		target: formLinkTargetSchema,
		/** As a destination's `datums`: absent matches automatically. */
		datums: z.array(formLinkDatumSchema).min(1).optional(),
	}),
]);
export const formOtherwiseSchema = formOtherwiseObjectSchema.superRefine(
	(value, ctx) => {
		if (value.kind === "link") uniqueFormLinkDatumNames(value.datums, ctx);
	},
);
export type FormOtherwise = z.infer<typeof formOtherwiseSchema>;
export type FormOtherwiseLink = Extract<FormOtherwise, { kind: "link" }>;

/** One link of a form as every rule, projection and index reads it: each
 *  destination in order, then the otherwise when it is a link. */
export type FormLinkEntry =
	| {
			readonly role: "destination";
			readonly link: FormLink;
			readonly index: number;
	  }
	| {
			readonly role: "otherwise";
			readonly link: {
				readonly uuid: Uuid;
				readonly target: FormLinkTarget;
				readonly datums?: readonly FormLinkDatum[];
			};
	  };

/** Every link of `form`, destinations first in array order, then the
 *  otherwise link. */
export function formLinkEntries(
	form: Pick<Form, "formLinks" | "otherwise">,
): readonly FormLinkEntry[] {
	const entries: FormLinkEntry[] = (form.formLinks ?? []).map(
		(link, index) => ({ role: "destination", link, index }),
	);
	const otherwise = form.otherwise;
	if (otherwise?.kind === "link")
		entries.push({
			role: "otherwise",
			link: {
				uuid: otherwise.uuid,
				target: otherwise.target,
				...(otherwise.datums === undefined ? {} : { datums: otherwise.datums }),
			},
		});
	return entries;
}

/**
 * A typed case identity used by a form submission operation.
 *
 * The five arms deliberately model author intent rather than CommCare's
 * free-form case-id calculate. A create owns a `new` target (optionally keyed
 * by a form field through Nova's stable namespaced-id derivation); later
 * operations may name an earlier create, the loaded
 * session case, a runtime expression, or the submitting worker's own record
 * (`worker-record`, the target of an `update` of `commcare-user` or a case link). The
 * validator owns the contextual rules (earlier-create order, repeat
 * correlation, session type, text expression result, and the worker record's
 * one operation per form) because those require the containing
 * form/module/doc.
 */
const newCaseTargetSchema = z
	.strictObject({
		kind: z.literal("new"),
		idFrom: uuidSchema.optional(),
		shareKeyAcrossRows: z.literal(true).optional(),
		expr: valueSchema.optional(),
	})
	.refine(
		({ idFrom, expr }) => idFrom === undefined || expr === undefined,
		"Choose a keyed field or an exact case ID expression.",
	)
	.refine(
		({ idFrom, shareKeyAcrossRows }) =>
			shareKeyAcrossRows === undefined || idFrom !== undefined,
		"Choose the answer that keys the same case in every row.",
	);

const operationCaseTargetSchema = z.strictObject({
	kind: z.literal("op"),
	opUuid: uuidSchema,
});

const sessionCaseTargetSchema = z.strictObject({ kind: z.literal("session") });

const expressionCaseTargetSchema = z.strictObject({
	kind: z.literal("expression"),
	expr: valueSchema,
});

const workerRecordCaseTargetSchema = z.strictObject({
	kind: z.literal("worker-record"),
});

export const caseTargetSchema = z.discriminatedUnion("kind", [
	newCaseTargetSchema,
	operationCaseTargetSchema,
	sessionCaseTargetSchema,
	expressionCaseTargetSchema,
	workerRecordCaseTargetSchema,
]);
export type CaseTarget = z.infer<typeof caseTargetSchema>;

const existingCaseTargetSchema = z.discriminatedUnion("kind", [
	operationCaseTargetSchema,
	sessionCaseTargetSchema,
	expressionCaseTargetSchema,
]);

/** An update's target: an existing case, or the submitting worker's record. */
const updateCaseTargetSchema = z.discriminatedUnion("kind", [
	operationCaseTargetSchema,
	sessionCaseTargetSchema,
	expressionCaseTargetSchema,
	workerRecordCaseTargetSchema,
]);

/**
 * `own` is the form's own case: the case a registration creates, or the one
 * a follow-up or close form loaded. Its case type is the module's and its
 * target follows the form's type, so it stores neither.
 */
export const CASE_OPERATION_ACTIONS = [
	"own",
	"create",
	"update",
	"close",
] as const;
export type CaseOperationAction = (typeof CASE_OPERATION_ACTIONS)[number];

/**
 * Platform-owned case types that an authored case operation may never create,
 * update, close, link to, or retype into.
 *
 * This is domain vocabulary, not an emitter detail: every authoring surface
 * filters the same closed set before construction, while the validator remains
 * the import/replay backstop.
 */
export const RESERVED_CASE_OPERATION_TYPES: ReadonlySet<string> = new Set([
	"commcare-user",
	"commcare-case-claim",
	"user-owner-mapping-case",
]);

/** Whether the create can label a new ordinary record with a system type
 * without granting it a worker identity or connecting it as a claim. */
export function caseCreateHasNoManagedIdentity(
	operation: CaseOperation,
): boolean {
	return (
		operation.action === "create" &&
		!operation.links?.length &&
		!operation.writes?.some(
			({ property }) => property === "external_id" || property === "hq_user_id",
		)
	);
}

/** Whether an update carries the worker guard that keeps a calculated
 * create's deterministic ID tied to its original type. */
export function caseOperationProtectsAuthoredKey(
	operation: CaseOperation,
): boolean {
	return (
		operation.action === "update" &&
		!(
			operation.placement?.kind === "save-to-case" &&
			operation.placement.noRetypeKeyGuard
		) &&
		(operation.retypeExpression !== undefined ||
			(operation.retype !== undefined &&
				(operation.retype !== operation.caseType ||
					(operation.placement?.kind === "save-to-case" &&
						operation.placement.keepRetypeKeyGuard === true))))
	);
}

/** The guards an operation's block may carry, in the order they stand. */
export const GUARD_KINDS = ["type", "retype", "text"] as const;
export type GuardKind = (typeof GUARD_KINDS)[number];

const guardTypeExpressionSchema = z.strictObject({
	guard: z.enum(GUARD_KINDS),
	value: valueSchema,
});

/** A write to a fixed text column an operation's writes reach: `external_id`,
 * `location_id`, and `hq_user_id`, which HQ copies into the external id. Its
 * value is normalized and held by the text guard. */
export function writesFixedTextColumn(write: { property: string }): boolean {
	return (
		write.property === "external_id" ||
		write.property === "location_id" ||
		write.property === "hq_user_id"
	);
}

/**
 * The guards an operation's block carries, in the order they stand. A type
 * guard holds each link to a case an expression names to that link's type;
 * a retype guard keeps an authored-key id from being retyped; a text guard
 * refuses a fixed-column value Core and HQ would trim, cap or leave blank.
 */
export function operationGuardKinds(operation: CaseOperation): GuardKind[] {
	const kinds: GuardKind[] = [];
	if ((operation.links ?? []).some(linkRequiresTypeGuard)) kinds.push("type");
	if (caseOperationProtectsAuthoredKey(operation)) kinds.push("retype");
	const withoutNativeTextGuard =
		operation.action === "create" &&
		operation.placement?.kind === "save-to-case" &&
		operation.placement.createScalars?.noTextGuard === true;
	const renameNeedsGuard =
		operation.rename !== undefined &&
		!(
			operation.placement?.kind === "save-to-case" &&
			operation.placement.noRenameGuard
		);
	const ownerNeedsGuard =
		operation.action === "update" &&
		operation.owner !== undefined &&
		!(
			operation.placement?.kind === "save-to-case" &&
			operation.placement.nativeOwnerUpdate !== undefined &&
			!operation.placement.nativeOwnerUpdate.guarded
		);
	if (
		!withoutNativeTextGuard &&
		(operation.action === "create" ||
			renameNeedsGuard ||
			ownerNeedsGuard ||
			(operation.writes ?? []).some(
				(write) =>
					writesFixedTextColumn(write) && write.nativeScalar === undefined,
			))
	)
		kinds.push("text");
	return kinds;
}

/** A calculation held by a specific saved guard, or the last guard by default. */
export function guardTypeExpressionOf(
	operation: CaseOperation,
	kind = operationGuardKinds(operation).at(-1),
): Expression | undefined {
	return operation.guardTypeExpressions?.find(({ guard }) => guard === kind)
		?.value;
}

/** The literal result of a specific saved guard, or the last guard by default. */
export function fixedRetypeGuardType(
	operation: CaseOperation,
	kind?: GuardKind,
): string | undefined {
	if (
		(operation.action !== "update" && operation.action !== "create") ||
		operation.placement?.kind !== "save-to-case"
	)
		return undefined;
	const active = operationGuardKinds(operation);
	const selected = kind ?? active.at(-1);
	if (
		selected === undefined ||
		!active.includes(selected) ||
		guardTypeExpressionOf(operation, selected) !== undefined
	)
		return undefined;
	return (
		operation.placement.fixedGuardTypes?.[selected] ??
		operation.placement.fixedRetypeGuardType
	);
}

/** The type physically written in a guard’s skipped branch when retained. */
export function savedSkippedGuardType(
	operation: CaseOperation,
	kind = operationGuardKinds(operation).at(-1),
): string | undefined {
	if (kind === undefined || operation.placement?.kind !== "save-to-case")
		return undefined;
	return (
		operation.placement.skippedGuardTypes?.[kind] ??
		operation.placement.skippedRetypeGuardType
	);
}

/** A saved guard may assign the original declared type after the main block
 * has finished saving its other fields. */
export function skippedRetypeGuardType(
	operation: CaseOperation,
	kind?: GuardKind,
): string | undefined {
	if (
		(operation.action !== "update" && operation.action !== "create") ||
		operation.retypeCondition === undefined ||
		operation.retypeCondition.kind === "match-all" ||
		operationGuardKinds(operation).length === 0 ||
		guardTypeExpressionOf(operation, kind) !== undefined
	)
		return undefined;
	return (
		fixedRetypeGuardType(operation, kind) ??
		savedSkippedGuardType(operation, kind) ??
		(operation.action === "update" ? operation.caseType : undefined)
	);
}

/**
 * The indices a write walks from its operation's case to the case it saves
 * to, each step the one a `prop` read's `ancestor` arm takes. Absent: the
 * operation's own case.
 */
export const caseWriteViaSchema = z.tuple(
	[relationStepSchema],
	relationStepSchema,
);
export type CaseWriteVia = [RelationStep, ...RelationStep[]];

/** A case editor's one-time assignment after the form's opening defaults.
 * Its owning load determines when it runs and which selected record it reads. */
export const formOpeningAssignmentSchema = z.strictObject({
	uuid: uuidSchema,
	field: uuidSchema,
	source: z.discriminatedUnion("kind", [
		z.strictObject({ kind: z.literal("own") }),
		z.strictObject({ kind: z.literal("worker-record") }),
		z.strictObject({ kind: z.literal("selection"), selection: uuidSchema }),
	]),
	via: caseWriteViaSchema.optional(),
	property: authoredCasePropertyNameSchema,
});
export type FormOpeningAssignment = z.infer<typeof formOpeningAssignmentSchema>;

export const caseOperationWriteSchema = z.strictObject({
	property: caseWritePropertyNameSchema,
	value: valueSchema,
	condition: conditionSchema.optional(),
	/** Follow these links from the selected record using the worker’s opening snapshot. */
	fromLinkedRecord: z.literal(true).optional(),
	/** Saves to the case these indices reach rather than the operation's own. */
	via: caseWriteViaSchema.optional(),
	/** Saves only when the answer differs from the case's current value. */
	onlyIfChanged: z.literal(true).optional(),
	/** The saved row checks that the source field exists in this submission. */
	requiresPresentAnswer: z.literal(true).optional(),
	/** A native Save to Case leaf that bypasses Nova's generated column guard. */
	nativeScalar: z.enum(["raw", "trimmed"]).optional(),
	/** An untyped Case Management leaf copies the answer's actual scalar class. */
	untypedAnswer: z.literal(true).optional(),
	/**
	 * A Save to Case leaf read from CommCare HQ whose name CommCare keeps for
	 * a case's own information: a held-only name (`standardCaseProperties.ts::
	 * isHeldOnlyCaseWriteName`), which the gate admits only with the mark, and
	 * a `date_opened` leaf that saves what a case change of Nova's own can't
	 * (`caseWriteMark.ts::openingDayWriteNeedsMark`), whose value the mark
	 * holds as the block saves it. Only the reading sets it, and no editor
	 * states it; a write keeps it only while it needs it (`caseWriteMark.ts::
	 * caseWriteMarkFlips`, which the reader settles a reading by and the
	 * reducer and commit gate settle every batch by). "lookup" records a
	 * held opening day supplied through a Hidden Value's table read. Older
	 * batches settled those answers implicitly, without the Project types.
	 * Their original true marks must still replay by that rule.
	 */
	reservedName: z.union([z.literal(true), z.literal("lookup")]).optional(),
});
export type CaseOperationWrite = {
	property: string;
	value: Expression;
	condition?: Expression;
	fromLinkedRecord?: true;
	via?: CaseWriteVia;
	onlyIfChanged?: true;
	requiresPresentAnswer?: true;
	nativeScalar?: "raw" | "trimmed";
	untypedAnswer?: true;
	reservedName?: true | "lookup";
};

/**
 * What one write saves to: its property on the case its `via` reaches. Two
 * writes of one key in one operation save to the same place, which the
 * validator refuses.
 */
export const caseWriteKeySchema = z.strictObject({
	property: caseWritePropertyNameSchema,
	via: caseWriteViaSchema.optional(),
});
export type CaseWriteKey = {
	property: string;
	via?: CaseWriteVia;
};

/** The key of `write`. */
export function caseWriteKeyOf(write: CaseWriteKey): CaseWriteKey {
	return write.via === undefined
		? { property: write.property }
		: { property: write.property, via: write.via };
}

/** The map key for an operation's write. Keep the complete path through
 * the indices, so the key agrees with sameCaseWriteKey. */
export function caseWriteKeyId(key: CaseWriteKey): string {
	return JSON.stringify([
		key.property,
		(key.via ?? []).map((step) => [
			step.identifier,
			step.throughCaseType ?? null,
		]),
	]);
}

/** The string standing for the key `write` saves to. */
export function caseWriteIdOf(write: CaseOperationWrite): string {
	return caseWriteKeyId(write);
}

/** Whether two keys name the same property on the same case. */
export function sameCaseWriteKey(a: CaseWriteKey, b: CaseWriteKey): boolean {
	if (a.property !== b.property) return false;
	const aVia = a.via ?? [];
	const bVia = b.via ?? [];
	return (
		aVia.length === bVia.length &&
		aVia.every(
			(step, index) =>
				step.identifier === bVia[index]?.identifier &&
				step.throughCaseType === bVia[index]?.throughCaseType,
		)
	);
}

export const caseOperationLinkSchema = z.strictObject({
	identifier: z.string(),
	targetType: z.string(),
	target: caseTargetSchema.nullable(),
	relationship: z.enum(["child", "extension"]),
	/** A required answer chooses the relationship of a held Advanced create. */
	relationshipQuestion: uuidSchema.optional(),
	/** A native Save to Case index submits the target ID independently of its type label. */
	keepTargetId: z.literal(true).optional(),
	/** A saved calculation on an unlink, or an unguarded lookup whose
	 * missing result removes the connection. The short form tests the
	 * index label. A different opening case type is a separate reference. */
	nativeIndex: z
		.union([
			z.enum(["empty", "lookup"]),
			z.strictObject({ lookupType: z.string().min(1) }),
		])
		.optional(),
});
export type CaseOperationLink = z.infer<typeof caseOperationLinkSchema>;

/** The saved type filter, independent of the label submitted to HQ. */
export function savedLinkLookupType(
	link: CaseOperationLink,
): string | undefined {
	const index = link.nativeIndex;
	if (typeof index === "object") return index.lookupType;
	return index === "lookup" ? link.targetType : undefined;
}

export function linkRequiresTypeGuard(link: CaseOperationLink): boolean {
	return (
		link.target?.kind === "expression" &&
		!link.keepTargetId &&
		savedLinkLookupType(link) === undefined
	);
}

/** Only keep the saved calculation when the link still has its matching target. */
export function linkKeepsNativeIndex(
	index: CaseOperationLink["nativeIndex"],
	target: CaseTarget | null,
): boolean {
	return index === "empty"
		? target === null
		: index !== undefined && target?.kind === "expression";
}

/**
 * Whether a link's saved-ID flag (`keepTargetId`) still describes it after
 * its target changes from `previous` to `next`: a target an expression
 * names, the same session case or worker record, or the same earlier case
 * change. Any other target is a new index the flag never described. The
 * reducer, the link retargeting intent and the edit rebase all ask this.
 */
export function linkKeepsSavedTargetId(
	previous: CaseTarget | null | undefined,
	next: CaseTarget | null | undefined,
): boolean {
	if (next?.kind === "expression") return true;
	if (next?.kind === "session" || next?.kind === "worker-record")
		return previous?.kind === next.kind;
	return (
		next?.kind === "op" &&
		previous?.kind === "op" &&
		previous.opUuid === next.opUuid
	);
}

/** These links do not require a case to have the written label after
 * earlier effects. A saved lookup filters by type on the opening cases. */
export function linksCaseIdWithoutTypeAssertion(
	link: CaseOperationLink,
): boolean {
	return (
		link.keepTargetId === true ||
		savedLinkLookupType(link) !== undefined ||
		link.target?.kind === "op"
	);
}

/**
 * One declared case effect of a form submission.
 *
 * `uuid` is reference identity and `id` is the author-facing/wire slug;
 * execution order is the array's own position, so an operation carries no
 * ordering slot at all. The action is the stored-shape discriminator: each arm
 * admits only the facets CommCare can execute for that action.
 *
 * Every arm holds an optional `placement`: where a published app already
 * keeps the change in CommCare HQ, held so a later publish keeps it there.
 * No mutation payload carries it.
 */
const submittedCaseAttributionShape = {
	/** Explicit values supplied by a form at submission. An empty slot uses
	 * the submitting worker and form completion time. */
	modifiedAt: valueSchema.optional(),
	modifiedBy: valueSchema.optional(),
} as const;

const caseOperationCommonShape = {
	...submittedCaseAttributionShape,
	uuid: uuidSchema,
	id: z.string(),
	caseType: z.string(),
	condition: conditionSchema.optional(),
	/** The close leaf is conditional independently of the block. */
	closeCondition: conditionSchema.optional(),
	forEach: z.strictObject({ repeat: uuidSchema }).optional(),
	writes: z.array(caseOperationWriteSchema).optional(),
	placement: casePlacementSchema.optional(),
} as const;

/**
 * The form's own case, first in every registration, follow-up and close form
 * of a module with a case type. Its `id` is the module's case type at birth,
 * made unique among the form's operation ids
 * (`caseOperationIdentifiers.ts::ownCaseOperationId`). Whether it runs is
 * the form's `openCondition` and `closeCondition`, never a condition of its
 * own, and it runs once per submission, never per repeat row.
 */
export const ownCaseOperationSchema = z.strictObject({
	...submittedCaseAttributionShape,
	uuid: uuidSchema,
	id: z.string(),
	action: z.literal("own"),
	/** Registration: the new case's name. Follow-up and close: a rename of
	 *  the case the form loaded. */
	name: valueSchema.optional(),
	/** Follow-up and close: the rename is saved only when it differs from
	 *  the case's name (`caseFacetOnlyIfChanged`). */
	nameOnlyIfChanged: z.literal(true).optional(),
	owner: valueSchema.optional(),
	ownerCondition: z.never().optional(),
	/** The owner is saved only when the answer is not blank
	 *  (`caseFacetOnlyIfChanged`). */
	ownerOnlyIfChanged: z.literal(true).optional(),
	writes: z.array(caseOperationWriteSchema).optional(),
	links: z.array(caseOperationLinkSchema).optional(),
	placement: casePlacementSchema.optional(),
	caseType: z.never().optional(),
	target: z.never().optional(),
	condition: z.never().optional(),
	closeCondition: z.never().optional(),
	closeAfter: z.never().optional(),
	forEach: z.never().optional(),
	rename: z.never().optional(),
	renameCondition: z.never().optional(),
	renameOnlyIfChanged: z.never().optional(),
	retype: z.never().optional(),
	guardTypeExpressions: z.never().optional(),
	retypeExpression: z.never().optional(),
	retypeCondition: z.never().optional(),
});

// An imported create can retain a calculation without making its case type
// dynamic. The commit gate checks that the concatenation gives `caseType`.
const caseTypeLiteralTermSchema = z.strictObject({
	kind: z.literal("term"),
	term: z.strictObject({ kind: z.literal("literal"), value: z.string() }),
});
const caseTypeCalculationSchema = z.strictObject({
	kind: z.literal("concat"),
	parts: z.tuple(
		[caseTypeLiteralTermSchema, caseTypeLiteralTermSchema],
		caseTypeLiteralTermSchema,
	),
});
export type CaseTypeCalculation = z.infer<typeof caseTypeCalculationSchema>;

const ownerAfterCreateSchema = z.strictObject({
	value: valueSchema,
	condition: conditionSchema.optional(),
	keepOwnerTextAfterWrites: z.literal(true).optional(),
	nativeUpdate: z
		.strictObject({
			position: z.number().int().nonnegative(),
			raw: z.literal(true).optional(),
			guarded: z.literal(true).optional(),
		})
		.optional(),
});
export type OwnerAfterCreate = z.infer<typeof ownerAfterCreateSchema>;

const caseTypeChoiceSchema = z.strictObject({
	condition: conditionSchema,
	otherwise: z.string(),
	reapplyPrimaryAtEnd: z.literal(true).optional(),
	keepPrimaryGuardLabel: z.literal(true).optional(),
});
export type CaseTypeChoice = z.infer<typeof caseTypeChoiceSchema>;

export function caseTypeChoiceRunConditionReason(
	choice: CaseTypeChoice | undefined,
): string | undefined {
	return choice?.reapplyPrimaryAtEnd || choice?.keepPrimaryGuardLabel
		? "This case type choice, brought in from CommCare HQ, runs every time the form is submitted."
		: undefined;
}

export function fixedCaseTypeOf(calculation: CaseTypeCalculation): string {
	return calculation.parts.map(({ term }) => term.value).join("");
}

export const caseOperationSchema = z.discriminatedUnion("action", [
	ownCaseOperationSchema,
	z.strictObject({
		...caseOperationCommonShape,
		action: z.literal("create"),
		typeCalculation: caseTypeCalculationSchema.optional(),
		typeChoice: caseTypeChoiceSchema.optional(),
		/** Computes the new case's actual type when the editor has no fixed type. */
		typeExpression: valueSchema.optional(),
		ownerCondition: conditionSchema.optional(),
		ownerAfterCreate: ownerAfterCreateSchema.optional(),
		closeAfter: z.literal(true).optional(),
		target: newCaseTargetSchema,
		name: valueSchema,
		keepNameText: z.literal(true).optional(),
		nameOnlyIfChanged: z.never().optional(),
		owner: valueSchema.optional(),
		ownerOnlyIfChanged: z.literal(true).optional(),
		links: z.array(caseOperationLinkSchema).optional(),
		rename: valueSchema.optional(),
		renameCondition: conditionSchema.optional(),
		renameOnlyIfChanged: z.never().optional(),
		retype: z.string().optional(),
		retypeExpression: valueSchema.optional(),
		guardTypeExpressions: z.array(guardTypeExpressionSchema).min(1).optional(),
		retypeCondition: conditionSchema.optional(),
	}),
	z.strictObject({
		...caseOperationCommonShape,
		action: z.literal("update"),
		ownerCondition: conditionSchema.optional(),
		closeAfter: z.literal(true).optional(),
		target: updateCaseTargetSchema,
		name: z.never().optional(),
		nameOnlyIfChanged: z.never().optional(),
		owner: valueSchema.optional(),
		ownerOnlyIfChanged: z.literal(true).optional(),
		rename: valueSchema.optional(),
		renameCondition: conditionSchema.optional(),
		renameOnlyIfChanged: z.literal(true).optional(),
		retype: z.string().optional(),
		/** The value a case's update submits for its new type. */
		retypeExpression: valueSchema.optional(),
		guardTypeExpressions: z.array(guardTypeExpressionSchema).min(1).optional(),
		retypeCondition: conditionSchema.optional(),
		links: z.array(caseOperationLinkSchema).optional(),
	}),
	z.strictObject({
		...caseOperationCommonShape,
		action: z.literal("close"),
		ownerCondition: z.never().optional(),
		closeAfter: z.never().optional(),
		target: existingCaseTargetSchema,
		name: z.never().optional(),
		nameOnlyIfChanged: z.never().optional(),
		owner: z.never().optional(),
		ownerOnlyIfChanged: z.never().optional(),
		rename: z.never().optional(),
		renameCondition: z.never().optional(),
		renameOnlyIfChanged: z.never().optional(),
		retype: z.never().optional(),
		guardTypeExpressions: z.never().optional(),
		retypeExpression: z.never().optional(),
		retypeCondition: z.never().optional(),
		links: z.never().optional(),
	}),
]);

/** A block which closes is a close operation unless it also carries
 * a facet that only an update can represent. Plain property writes fit both. */
/** Why a case change can't change its new case's owner after creating it,
 * one cause per value, in the order {@link laterOwnerIneligibility} checks. */
export type LaterOwnerIneligibility =
	| "save-to-case"
	| "create"
	| "survey"
	| "only-change"
	| "repeat"
	| "case-id"
	| "condition"
	| "close"
	| "case-type"
	| "owner-setting"
	| "link";

/** The first reason `operation` can't change its new case's owner after
 * creating it, or `undefined` where it can. A later owner CommCare HQ saved
 * in Save to Case (`nativeUpdate`) needs only to stay a Save to Case change;
 * any other one works on the ordinary fresh root create alone. */
export function laterOwnerIneligibility(
	operation: CaseOperation,
	formType: FormType,
	singleOperation: boolean,
): LaterOwnerIneligibility | undefined {
	if (
		operation.action === "create" &&
		operation.ownerAfterCreate?.nativeUpdate !== undefined
	)
		return operation.placement?.kind === "save-to-case"
			? undefined
			: "save-to-case";
	if (operation.action !== "create" || operation.target.kind !== "new")
		return "create";
	if (formType !== "survey") return "survey";
	if (!singleOperation) return "only-change";
	if (operation.forEach !== undefined) return "repeat";
	if (
		operation.target.idFrom !== undefined ||
		operation.target.expr !== undefined
	)
		return "case-id";
	if (operation.condition !== undefined) return "condition";
	if (
		operation.closeAfter !== undefined ||
		operation.closeCondition !== undefined
	)
		return "close";
	if (
		operation.typeCalculation !== undefined ||
		operation.typeChoice !== undefined ||
		operation.typeExpression !== undefined
	)
		return "case-type";
	if (
		operation.ownerCondition !== undefined ||
		operation.ownerOnlyIfChanged !== undefined
	)
		return "owner-setting";
	if ((operation.links?.length ?? 0) > 0) return "link";
	return undefined;
}

/** The ordinary fresh root create is the only case change whose block may
 * set an initial owner and then change it under a separate condition. */
export function canSetOwnerAfterCreate(
	operation: CaseOperation,
	formType: FormType,
	singleOperation: boolean,
): boolean {
	return (
		laterOwnerIneligibility(operation, formType, singleOperation) === undefined
	);
}

export function hasUpdateOnlyCaseFacets(operation: {
	readonly rename?: unknown;
	readonly retype?: unknown;
	readonly retypeExpression?: unknown;
	readonly owner?: unknown;
	readonly links?: readonly unknown[];
}): boolean {
	return (
		operation.rename !== undefined ||
		operation.retype !== undefined ||
		operation.retypeExpression !== undefined ||
		operation.owner !== undefined ||
		(operation.links?.length ?? 0) > 0
	);
}

/**
 * The name and owner facets an operation saves only when changed, as HQ's
 * build applies `update_mode: "edit"` to the `name` and `owner_id` keys of
 * an update map (`xform.py::XFormCaseBlock.add_case_updates`): the key's
 * leaf is relevant only while the answer differs from the case's
 * `case/<key>` in the casedb when the form opened. A case holds its name as
 * `case_name`, so a rename is saved only when it differs from the name; a
 * case holds its owner as an attribute, so `case/owner_id` is empty
 * (`XPathNodeset.unpack` of no node is "") and the owner is saved only when
 * the answer is not blank. On a case the form creates, HQ's build then
 * leaves the create block's own owner as `-` (`autoset_owner_id_for_*`
 * finds `owner_id` among the updates), so a blank answer leaves it unowned.
 *
 * - `nameOnlyIfChanged`: the own arm's rename on a follow-up or close form.
 * - `renameOnlyIfChanged`: an update's rename.
 * - `ownerOnlyIfChanged`: the owner of the own arm, a create or an update.
 */
export type CaseFacetOnlyIfChanged =
	| "nameOnlyIfChanged"
	| "renameOnlyIfChanged"
	| "ownerOnlyIfChanged";

/** The facet each flag saves only when changed. */
export const CASE_FACET_OF_ONLY_IF_CHANGED = {
	nameOnlyIfChanged: "name",
	renameOnlyIfChanged: "rename",
	ownerOnlyIfChanged: "owner",
} as const satisfies Record<
	CaseFacetOnlyIfChanged,
	"name" | "rename" | "owner"
>;

/** Whether some write or facet of `operation` is saved only when changed. */
export function operationSavesOnlyChanged(operation: {
	readonly writes?: readonly CaseOperationWrite[];
	readonly nameOnlyIfChanged?: true;
	readonly renameOnlyIfChanged?: true;
	readonly ownerOnlyIfChanged?: true;
}): boolean {
	return (
		operation.nameOnlyIfChanged === true ||
		operation.renameOnlyIfChanged === true ||
		operation.ownerOnlyIfChanged === true ||
		(operation.writes ?? []).some((write) => write.onlyIfChanged === true)
	);
}

type CaseOperationFacets = {
	modifiedAt?: Expression;
	modifiedBy?: Expression;
	uuid: Uuid;
	id: string;
	name?: Expression;
	nameOnlyIfChanged?: true;
	owner?: Expression;
	ownerOnlyIfChanged?: true;
	writes?: CaseOperationWrite[];
	links?: CaseOperationLink[];
	placement?: CasePlacement;
};

/** The form's own case: no stored case type, target, condition or repeat. */
export type OwnCaseOperation = CaseOperationFacets & {
	action: "own";
	caseType?: undefined;
	typeExpression?: undefined;
	target?: undefined;
	condition?: undefined;
	ownerCondition?: undefined;
	ownerAfterCreate?: undefined;
	closeCondition?: undefined;
	closeAfter?: undefined;
	forEach?: undefined;
	rename?: undefined;
	renameCondition?: undefined;
	renameOnlyIfChanged?: undefined;
	retype?: undefined;
	guardTypeExpressions?: undefined;
	retypeExpression?: undefined;
	retypeCondition?: undefined;
};

/** A create, update or close: it names its case type and its target. */
export type TargetedCaseOperation = CaseOperationFacets & {
	action: Exclude<CaseOperationAction, "own">;
	caseType: string;
	typeCalculation?: CaseTypeCalculation;
	typeChoice?: CaseTypeChoice;
	typeExpression?: Expression;
	/** Keep the root Text answer in this imported create’s submission. */
	keepNameText?: true;
	target: CaseTarget;
	condition?: Expression;
	ownerCondition?: Expression;
	ownerAfterCreate?: OwnerAfterCreate;
	closeCondition?: Expression;
	closeAfter?: true;
	forEach?: { repeat: Uuid };
	rename?: Expression;
	renameCondition?: Expression;
	renameOnlyIfChanged?: true;
	retype?: string;
	guardTypeExpressions?: z.infer<typeof guardTypeExpressionSchema>[];
	retypeExpression?: Expression;
	retypeCondition?: Expression;
};

/**
 * The read model shared by operation consumers.
 *
 * Runtime admission is deliberately stricter than this convenient projection:
 * `caseOperationSchema` is the authoritative action-discriminated stored shape.
 * Keeping the common facet view here lets generic walkers and mutation planners
 * inspect an already-parsed operation without re-distributing every helper over
 * the create, update and close arms; only the own arm stands apart, because
 * its case type and target are the form's. Read them through
 * `operationCaseType` and `operationTarget`.
 */
export type CaseOperation = OwnCaseOperation | TargetedCaseOperation;

/** Each linked case has its own update map, keyed by the connection names
 * that identify it on this load. Neither names nor properties contain "/". */
export function loadUpdateKey(
	property: string,
	via?: CaseWriteVia | readonly string[],
): string {
	if (!via?.length) return property;
	const path = via.map((step) =>
		typeof step === "string" ? step : step.identifier,
	);
	return [...path, property].join("/");
}

/** Advanced Case Management combines all changes on one load into one
 * update map. The last assignment wins before relevance or edit checks. */
export function updateSourcesByLoad(
	loads: Iterable<readonly [string | number, CaseOperation]>,
): ReadonlyMap<Uuid, ReadonlyMap<string, Uuid>> {
	const groups = new Map<string | number, Map<string, Uuid>>();
	const result = new Map<Uuid, ReadonlyMap<string, Uuid>>();
	for (const [load, operation] of loads) {
		let sources = groups.get(load);
		if (!sources) {
			sources = new Map();
			groups.set(load, sources);
		}
		result.set(operation.uuid, sources);
		for (const write of operation.writes ?? [])
			sources.set(loadUpdateKey(write.property, write.via), operation.uuid);
		if (operation.owner !== undefined) sources.set("owner_id", operation.uuid);
		if (operation.name !== undefined || operation.rename !== undefined)
			sources.set("case_name", operation.uuid);
	}
	return result;
}

export function caseHasSubmittedAttribution(operation: CaseOperation): boolean {
	return (
		operation.modifiedAt !== undefined || operation.modifiedBy !== undefined
	);
}

/**
 * The same strict runtime parser with its output viewed through the common
 * read model. Generic containers use this when they do not need arm-specific
 * construction, while `caseOperationSchema.options` remains available to
 * action-aware mutation schemas.
 */
export const caseOperationReadSchema: z.ZodType<CaseOperation> =
	caseOperationSchema;

/** Whether `operation` is the form's own case. */
export function isOwnCaseOperation(
	operation: CaseOperation,
): operation is OwnCaseOperation {
	return operation.action === "own";
}

/**
 * A close or a fixed-column change routed by a selected or allocated ID
 * needs the row itself. An unconditional type assignment also defines the
 * schema for any properties saved directly in that block, regardless of
 * which type a previous block left on the case.
 */
export function targetsCaseIdWithoutTypeAssertion(
	operation: CaseOperation,
): boolean {
	if (
		(operation.action === "update" || operation.action === "close") &&
		operation.target.kind === "expression" &&
		operation.placement?.kind === "save-to-case" &&
		operation.placement.keepTargetId === true
	)
		return true;
	if (
		operation.action === "own" ||
		operation.action === "create" ||
		(operation.target.kind !== "op" && operation.target.kind !== "session") ||
		operation.links?.some((link) => link.target !== null)
	)
		return false;
	const assignsType =
		operation.retype !== undefined || operation.retypeExpression !== undefined;
	// Nova's existing same-type assignments rely on the source type check
	// to make that assignment idempotent, including on a deterministic ID.
	if (
		operation.retype === operation.caseType &&
		operation.retypeExpression === undefined &&
		!(
			operation.placement?.kind === "save-to-case" &&
			operation.placement.noRetypeKeyGuard
		)
	)
		return false;
	if (
		assignsType &&
		(operation.retypeCondition === undefined ||
			operation.retypeCondition.kind === "match-all") &&
		!operation.writes?.some((write) => write.via !== undefined)
	)
		return true;
	return (
		!operation.writes?.length &&
		(operation.action === "close" ||
			operation.closeAfter === true ||
			operation.rename !== undefined ||
			operation.owner !== undefined ||
			assignsType)
	);
}

/**
 * The case type `operation` works on: the module's case type for the own
 * arm (`undefined` when the form's module has none or the form is in no
 * module), else the type it stores.
 */
export function operationCaseType(
	doc: {
		readonly formOrder: Readonly<Record<string, readonly string[]>>;
		readonly modules: Readonly<
			Record<string, { readonly caseType?: string } | undefined>
		>;
	},
	formUuid: Uuid,
	operation: CaseOperation,
): string | undefined {
	if (operation.action !== "own") return operation.caseType;
	const moduleUuid = firstModuleListingForm(doc.formOrder, formUuid);
	return moduleUuid === undefined
		? undefined
		: doc.modules[moduleUuid]?.caseType;
}

/**
 * The case `operation` works on: for the own arm, the case a registration
 * creates (`new`) or the case any other form loaded (`session`); else the
 * target it stores. The own arm on a survey form is refused by the
 * validator, so the `session` answer there is never acted on.
 */
export function operationTarget(
	operation: CaseOperation,
	formType: FormType,
): CaseTarget {
	if (operation.action !== "own") return operation.target;
	return formType === "registration" ? { kind: "new" } : { kind: "session" };
}

/**
 * Whether `operation` runs once for each case a several-case form selected:
 * the own arm, an update or close of the loaded case (`session` target), and
 * a create with a link to the loaded case, which makes one case under each
 * selected case. Inside that iteration, `session` names the current selected
 * case, so a session reference there is never ambiguous; every other
 * operation runs once for the form, where `session` names no one case. On a
 * form that loads one case the iteration has one member and the answer
 * changes nothing.
 */
export function caseOperationRunsPerSelectedCase(
	operation: CaseOperation,
): boolean {
	if (operation.action === "own") return true;
	if (
		operation.placement?.kind === "save-to-case" &&
		operation.placement.runsPerSelectedCase
	)
		return true;
	if (operation.action === "create")
		return (operation.links ?? []).some(
			(link) => link.target?.kind === "session",
		);
	return operation.target.kind === "session";
}

/**
 * The operation sequence — which is simply the array, copied so callers can
 * sort or splice it without reaching into the form.
 *
 * `caseOperations` is ordered, so there is nothing to derive and this reads as
 * a no-op. It stays because every emitter and planner names the sequence
 * through it: one seam means no two of them can order a form differently.
 */
export function orderedCaseOperations(form: {
	readonly caseOperations?: readonly CaseOperation[];
}): CaseOperation[] {
	return [...(form.caseOperations ?? [])];
}

/** Reorder the surviving recorded siblings while leaving slots for new
 * siblings in the sequence chosen by the current editor. */
export function orderHeldCaseChangeSiblings<T>(
	items: readonly T[],
	held: readonly string[] | undefined,
	nameOf: (item: T) => string | undefined,
): T[] {
	if (!held?.length) return [...items];
	const order = new Map(held.map((name, index) => [name, index]));
	const rank = (item: T) => order.get(nameOf(item) ?? "");
	const surviving = items.flatMap((item) => {
		const index = rank(item);
		return index === undefined ? [] : [{ item, index }];
	});
	surviving.sort((a, b) => a.index - b.index);
	let next = 0;
	return items.map((item) =>
		rank(item) === undefined ? item : surviving[next++].item,
	);
}

/** Relative positions of each adopted case-change group in the data
 * instance and editor controls. The two orders can differ. */
export const caseChangeGroupPositionsSchema = z
	.array(
		z.strictObject({
			group: z.string().regex(XML_NCNAME_PATTERN),
			parent: uuidSchema.optional(),
			defaultPosition: z.enum(["first", "last"]),
			beforeDataField: z.union([uuidSchema, z.literal("end")]).optional(),
			beforeControlField: z.union([uuidSchema, z.literal("end")]).optional(),
			/** For a selected-case repeat, the groups in its row and the
			 * original order of the generated case blocks within each group. */
			selectedRowGroups: z
				.array(
					z.strictObject({
						group: z.string().regex(XML_NCNAME_PATTERN),
						children: z.array(z.string().regex(XML_NCNAME_PATTERN)),
					}),
				)
				.min(1)
				.optional(),
		}),
	)
	.min(1)
	.refine(
		(positions) =>
			new Set(positions.map(({ group, parent }) => `${parent ?? ""}/${group}`))
				.size === positions.length,
	);

/** An explicit operation move changes the relative slots of the moved
 * changes in the selected row. Keep the other controls and case blocks in
 * their held slots. */
export function caseChangeGroupsAfterOperationMove(
	form: Pick<Form, "caseChangeGroups">,
	operations: readonly CaseOperation[],
) {
	return form.caseChangeGroups?.map((outer) => {
		if (!outer.selectedRowGroups) return outer;
		return {
			...outer,
			selectedRowGroups: outer.selectedRowGroups.map((inner) => {
				const order = operations.flatMap((operation) => {
					const position = operation.placement;
					if (
						operation.action === "own" ||
						position?.kind !== "save-to-case" ||
						(position.parent ?? position.repeat) !== outer.parent ||
						position.path[0] !== outer.group ||
						position.path[2] !== inner.group ||
						!position.path[3]
					)
						return [];
					return [position.path[3]];
				});
				return {
					...inner,
					children: orderHeldCaseChangeSiblings(
						inner.children,
						order,
						(name) => name,
					),
				};
			}),
		};
	});
}

export const formSchema = z.strictObject({
	/** Source or first-published names of the records this form opens. */
	heldSelectionTags: z.record(uuidSchema, advancedTagSchema).optional(),
	/** Absent derives the ordinary menu choices. An empty list explicitly opens without a selection. */
	caseSelections: z.array(formCaseSelectionSchema).optional(),
	/** A second way to open an ordinary form, in its own menu position. */
	shadowOf: sharedFormSchema.optional(),
	computedDatums: z.array(computedEntryValueSchema).optional(),
	openingAssignments: z.array(formOpeningAssignmentSchema).optional(),
	/** Adopted assignments keep their saved map order when questions move. */
	heldOpeningOrder: z.literal(true).optional(),
	/** Adopted case-change groups can have different positions in the
	 * submitted data and in the form editor's controls. */
	caseChangeGroups: caseChangeGroupPositionsSchema.optional(),
	/** The opened record's saved assignment map in an adopted basic form.
	 * Its case editor preserves that map. New forms get an editor with an
	 * Add property control for these values. */
	heldBasicOpening: z.literal(true).optional(),
	/** The finish button on Web Apps. An absent source uses the platform's
	 * default; an explicitly empty source is a button with no text. Other
	 * languages use the form's submit-label translation unit. */
	submitLabel: z.strictObject({ text: z.string().optional() }).optional(),
	/** The Web Apps receipt, keyed by the account language on the server.
	 * HQ keeps saved text for a language after it is removed from the app,
	 * and shows a worker the text saved under their account language's code
	 * whatever that code is (`submission_post.py::_get_form_submission_text`),
	 * so a key outside the app languages' code grammar is held as saved. */
	submissionConfirmation: z
		.strictObject({
			text: z.string().optional(),
			otherAccountLanguages: ownRecordSchema(z.string(), z.string()).optional(),
		})
		.optional(),
	dataRootName: formRootNameSchema.optional(),
	entryPoint: formEntryPointSchema.optional(),
	/** Case creations whose IDs a caller supplies when opening this form through a deep link.
	 * The source form owns these choices even when only a second menu offers the link. */
	entryCaseCreations: z.array(uuidSchema).min(1).optional(),
	/** The existing form text whose presence submits this form when Web Apps opens it. */
	automaticSubmissionText: behaviorTextSchema.optional(),
	skipAutomaticSyncText: behaviorTextSchema.optional(),
	validateChangedAnswersText: behaviorTextSchema.optional(),
	activityKeyText: behaviorTextSchema.optional(),
	activityTitleText: behaviorTextSchema.optional(),
	activityWindowText: behaviorTextSchema.optional(),
	savedFormDescriptorText: behaviorTextSchema.optional(),
	uuid: uuidSchema,
	id: z.string(),
	name: z.string(),
	type: z.enum(FORM_TYPES),
	purpose: z.string().optional(),
	/**
	 * Optional running-app menu visibility rule. The Expression AST keeps
	 * references typed and rename-safe; validator context rules decide which
	 * terms are meaningful for this form's navigation position.
	 */
	displayCondition: conditionSchema.optional(),
	badge: menuBadgeSchema.optional(),
	/**
	 * Present when the form is off the menu: no menu lists it, whatever
	 * `displayCondition` says. The condition keeps applying once the form
	 * is back on the menu. A form off the menu still opens from an
	 * after-submit link and from an entry point.
	 */
	hiddenFromMenu: z.literal(true).optional(),
	/** Independently requests device location when this form opens on Android. */
	captureLocation: z.literal(true).optional(),
	/** Text formatting is off for the whole form: no label, choice or help text writes a markdown
	 *  form, so each shows as its platform shows a text without one. */
	plainText: z.literal(true).optional(),
	/**
	 * When a registration creates its case; absent, on every submission.
	 * Registration only (`OPEN_CONDITION_WRONG_TYPE`).
	 */
	openCondition: conditionSchema.optional(),
	/**
	 * When the form closes its own case. A close form closes it on every
	 * submission when this is absent; a registration closes the case it
	 * creates only when this is present. Registration and close only
	 * (`CLOSE_CONDITION_WRONG_TYPE`).
	 */
	closeCondition: conditionSchema.optional(),
	/**
	 * Where a published app keeps this form's own close when it has a Save
	 * to Case block of its own, held so a later publish keeps it there. No
	 * mutation payload carries it.
	 */
	ownClosePlacement: ownClosePlacementSchema.optional(),
	/**
	 * Where a form without destinations goes after submit. Refused beside
	 * `formLinks` (`POST_SUBMIT_BESIDE_FORM_LINKS`); a form with destinations
	 * says where it goes when none runs with `otherwise`.
	 */
	postSubmit: z.enum(POST_SUBMIT_DESTINATIONS).optional(),
	/**
	 * Where the app goes after this form is submitted. Every destination
	 * whose condition holds runs, in array order: on Android each after the
	 * one before it finishes, in Web Apps only the first (`platforms.ts`,
	 * `after-submit-several-destinations`). A destination with no condition
	 * and no carried case runs every time. `otherwise` is where the form goes
	 * when no destination that may not run runs
	 * (`afterSubmit.ts::formLinkMayNotRun`). Array position is the order;
	 * each link carries its own uuid. `[]` is not a state: the reducers
	 * delete the slot when the last link goes.
	 */
	formLinks: z.array(formLinkSchema).min(1).optional(),
	/**
	 * Present only beside `formLinks`, and only while some destination may
	 * not run (`FORM_OTHERWISE_UNREACHABLE`). A built-in destination or a
	 * link; absent, the app home follows.
	 */
	otherwise: formOtherwiseSchema.optional(),
	/** Ordered, typed case effects: what one submission does to the case
	 *  universe, in the order the runtime applies it. */
	caseOperations: z.array(caseOperationReadSchema).optional(),
	/**
	 * Image shown on the form's menu tile — the per-form
	 * affordance within a module's menu.
	 */
	icon: iconRefSchema.optional(),
	sharedMediaInAllLanguages: sharedNavigationMediaSchema.optional(),
	mediaByLanguage: navigationMediaSchema(iconRefSchema).optional(),
	mediaByFormerCode: formerNavigationMediaSchema(iconRefSchema).optional(),
	/** Audio version of the form's menu label, for audio-prompt playback. */
	audioLabel: mediaAssetIdSchema.optional(),
});
export type Form = z.infer<typeof formSchema>;
/** Authored effect slots, excluding the timestamp of an emitted bare own block. */
export function ownCaseOperationHasEffects(
	operation: Extract<CaseOperation, { action: "own" }>,
): boolean {
	return (
		operation.name !== undefined ||
		operation.owner !== undefined ||
		(operation.writes?.length ?? 0) > 0 ||
		(operation.links?.length ?? 0) > 0
	);
}

/** A physical case selection addresses a restored record by its entry ID. */
export function isSelectedEntryCaseTarget(
	target: CaseTarget | null | undefined,
): boolean {
	if (
		target?.kind !== "expression" ||
		target.expr.kind !== "term" ||
		target.expr.term.kind !== "session-datum"
	)
		return false;
	const { kind } = target.expr.term.datum;
	return kind === "form-selection" || kind === "selected-case";
}

/** An Advanced index keeps the selected ID and the saved index type
 * independently of any case type assignment earlier in the form. */
export function advancedIndexHoldsSelectedId(
	placement: Pick<NonNullable<CaseOperation["placement"]>, "kind"> | undefined,
	target: CaseTarget | null,
): boolean {
	return (
		placement?.kind === "advanced" &&
		(target?.kind === "session" || isSelectedEntryCaseTarget(target))
	);
}

/** A non-create with no update leaves normally writes its declared type
 * before closing the case or saving its links. Retained close-only and
 * index-only blocks, and direct IDs with several possible types, can omit it. */
export function omitsEmptyCaseUpdate(
	operation: CaseOperation,
	producer: CaseOperation | undefined,
	severalTypes: boolean,
	closes: boolean,
): boolean {
	return (
		(operation.action === "close" && operation.closeCondition !== undefined) ||
		(operation.placement?.kind === "save-to-case" &&
			operation.placement.noImplicitUpdate === true) ||
		((severalTypes ||
			(producer?.action === "create" &&
				(producer.typeExpression !== undefined ||
					producer.typeChoice !== undefined))) &&
			(closes || (operation.links?.length ?? 0) > 0))
	);
}

/** A guarded, repeated, owner or name update binds its worker target to the opened case database. */
export function workerUpdateUsesOpeningCase(operation: CaseOperation): boolean {
	return (
		operation.action === "update" &&
		operation.target.kind === "worker-record" &&
		(operation.condition !== undefined ||
			operation.forEach !== undefined ||
			operation.owner !== undefined ||
			operation.rename !== undefined)
	);
}

/** A worker starting value runs on an editable worker load. HQ's basic
 * User Properties editor can create updates, but has no starting-value control. */
export function opensWithWorkerValue(form: Form): boolean {
	return Boolean(
		form.openingAssignments?.some((row) => row.source.kind === "worker-record"),
	);
}

export function usesFormEntryActions(form: Form): boolean {
	return (
		form.caseSelections !== undefined ||
		Boolean(form.computedDatums?.length) ||
		Boolean(
			form.openingAssignments?.some(
				(row) => row.source.kind !== "own" || !form.heldBasicOpening,
			),
		)
	);
}

export type FormKindMetadata = {
	icon: string;
	saDocs: string;
};
export const formMetadata: FormKindMetadata = {
	icon: "tabler:file-text",
	saDocs:
		"A form is a single data-collection surface within a module. Its type (registration/followup/close/survey) determines its case behavior.",
};
