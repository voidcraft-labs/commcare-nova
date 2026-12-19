/** Shared UUID-addressed vocabulary for case-operation tools. */

import { z } from "zod";
import { MAX_CASE_TYPE_LENGTH } from "@/lib/commcare";
import { caseWriteKeyId } from "@/lib/doc/caseWriteKeys";
import {
	caseOperationIdVerdict,
	caseOperationLinkIdentifierVerdict,
	caseOperationWritePropertyVerdict,
} from "@/lib/doc/identifierVerdicts";
import {
	type BlueprintDoc,
	CASE_CLAIM_CASE_TYPE,
	CASE_OPERATION_IDENTIFIER_FORMAT_MESSAGE,
	CASE_OPERATION_IDENTIFIER_REGEX,
	CASE_OPERATION_PROPERTY_FORMAT_MESSAGE,
	CASE_OPERATION_PROPERTY_REGEX,
	type CaseOperation,
	type CaseWriteVia,
	caseOperationSchema,
	isReservedCaseOperationWrite,
	type OwnCaseOperation,
	operationWithSharedLookups,
	orderedCaseOperations,
	RESERVED_CASE_OPERATION_TYPES,
	type RelationStep,
	USERCASE_CASE_TYPE,
	type Uuid,
	uuidSchema,
} from "@/lib/domain";
import {
	CASE_TYPE_PATTERN,
	conditionSchema,
	valueSchema,
} from "@/lib/domain/expression";

export {
	type CasePlacementRead,
	formCasePlacementReads,
} from "../../authoring/casePlacementWords";

import {
	type FormAddress,
	type FormAddressResolution,
	resolveFormAddress,
} from "../shared/entityAddresses";

export { formAddressSchema as operationAddressSchema } from "../shared/entityAddresses";

/** A shared entry owns its choices and destinations. Editing its parent's
 * case changes affects every entry, so the caller must address that form. */
export function resolveOperationAddress(
	doc: BlueprintDoc,
	input: FormAddress,
): FormAddressResolution {
	const address = resolveFormAddress(doc, input);
	if (!address.ok || !address.form.shadowOf) return address;
	const parent = doc.forms[address.form.shadowOf.form];
	return {
		ok: false,
		error: `“${address.form.name}” uses the case changes in “${parent?.name ?? "the shared form"}”. You can edit them on that form (${address.form.shadowOf.form}).`,
	};
}

const CASE_TYPE_FORMAT_MESSAGE =
	"A case type holds only letters, digits, underscores, or hyphens.";
const RESERVED_CASE_TYPE_MESSAGE =
	"That case type is platform-owned and cannot be changed by an authored operation.";

const caseTypeNameInputSchema = z
	.string()
	.regex(CASE_TYPE_PATTERN, CASE_TYPE_FORMAT_MESSAGE)
	.max(MAX_CASE_TYPE_LENGTH);

const caseTypeInputSchema = caseTypeNameInputSchema.refine(
	(value) => !RESERVED_CASE_OPERATION_TYPES.has(value),
	RESERVED_CASE_TYPE_MESSAGE,
);

/** An update's case type: any authored type, or `commcare-user`, the
 *  worker's own record, which only an update targeting `worker-record`
 *  saves to (the gate holds that pairing). */
const updateCaseTypeInputSchema = caseTypeNameInputSchema.refine(
	(value) =>
		value === USERCASE_CASE_TYPE || !RESERVED_CASE_OPERATION_TYPES.has(value),
	RESERVED_CASE_TYPE_MESSAGE,
);

const operationIdInputSchema = z
	.string()
	.regex(
		CASE_OPERATION_IDENTIFIER_REGEX,
		CASE_OPERATION_IDENTIFIER_FORMAT_MESSAGE,
	)
	.superRefine((value, ctx) => {
		const verdict = caseOperationIdVerdict(value, new Set(), "suggested");
		if (verdict.ok) return;
		ctx.addIssue({ code: "custom", message: verdict.userMessage });
	});

const propertyInputSchema = z
	.string()
	.regex(CASE_OPERATION_PROPERTY_REGEX, CASE_OPERATION_PROPERTY_FORMAT_MESSAGE)
	.superRefine((value, ctx) => {
		// The name and owner of a case above are writes through `via`; whether
		// this write walks one is its object's to say (`facetNeedsVia`). A name
		// only a write brought in from CommCare HQ saves may be that write sent
		// back as it is, which the commit gate tells from a new one.
		const verdict = caseOperationWritePropertyVerdict(
			value,
			new Set(),
			true,
			true,
		);
		if (verdict.ok) return;
		ctx.addIssue({ code: "custom", message: verdict.userMessage });
	});

const linkIdInputSchema = z
	.string()
	.max(255)
	.superRefine((value, ctx) => {
		// Action names depend on the committed operation's wire placement.
		const verdict = caseOperationLinkIdentifierVerdict(
			value,
			new Set(),
			"suggested",
			true,
		);
		if (verdict.ok) return;
		ctx.addIssue({ code: "custom", message: verdict.userMessage });
	})
	.describe(
		"A connection name. Start with a letter or underscore. When CommCare HQ builds this change as an Advanced open action, the name can also use periods. An Android-only app can write names with supported letters such as É or Ω.",
	);

const newTargetInputSchema = z.strictObject({
	kind: z.literal("new"),
	idFrom: uuidSchema
		.optional()
		.describe(
			"Optional field UUID whose answer deterministically keys the case",
		),
	shareKeyAcrossRows: z
		.literal(true)
		.optional()
		.describe(
			"Use a text-valued or whole-number answer outside the repeat when every row should share the same case.",
		),
	expr: valueSchema
		.optional()
		.describe(
			"An exact case ID expression, separate from the derived field key. A root create runs it when the form opens; one in a repeat runs it in each row.",
		),
});

const operationTargetInputSchema = z.strictObject({
	kind: z.literal("op"),
	opUuid: uuidSchema.describe("UUID of an earlier create operation"),
});

const sessionTargetInputSchema = z
	.strictObject({ kind: z.literal("session") })
	.describe(
		"The single record selected before this form opens. Unavailable in registration and survey forms; it is not the record a registration creates.",
	);

const expressionTargetInputSchema = z.strictObject({
	kind: z.literal("expression"),
	expr: valueSchema.describe(
		"An existing record ID. For a selected record's parent, use via(ancestor('parent'), #case/case_id). The relationship must exist and lead to the target case type.",
	),
});

const workerRecordTargetInputSchema = z
	.strictObject({ kind: z.literal("worker-record") })
	.describe(
		"The submitting worker's commcare-user record. A case name or owner change can run on its own condition while other saves still run. The worker's account and this record's ID stay the same. Use a root condition or run once for each entry in one ordinary repeating section. A repeat condition is checked per entry. The last matching entry's update takes effect. This target takes no links or retype.",
	);

const existingTargetInputSchema = z.discriminatedUnion("kind", [
	operationTargetInputSchema,
	sessionTargetInputSchema,
	expressionTargetInputSchema,
]);

/** An update's target: an existing case, or the worker's own record, which
 *  only an update saves to (`lib/domain/forms.ts::caseOperationSchema`). */
const updateTargetInputSchema = z.discriminatedUnion("kind", [
	operationTargetInputSchema,
	sessionTargetInputSchema,
	expressionTargetInputSchema,
	workerRecordTargetInputSchema,
]);

/** The links a write walks from its operation's case to the case it saves
 *  to, one step per link; the field tool's `caseWrite.via` shares it. */
export const caseWriteViaInputSchema = z
	.array(
		z.strictObject({
			identifier: linkIdInputSchema,
			throughCaseType: caseTypeInputSchema.optional(),
		}),
	)
	.min(1);

/** A `caseWriteViaInputSchema` walk as the domain's non-empty tuple. Its
 *  callers are a parsed value, which the schema's `min(1)` keeps non-empty,
 *  and the change schema's duplicate-key refinement, which skips an empty
 *  walk that `min(1)` has already refused; an empty one here is a caller
 *  that checked neither. */
export function toCaseWriteVia(via: readonly RelationStep[]): CaseWriteVia {
	const [first, ...rest] = via;
	if (first === undefined)
		throw new Error(
			"A save to a case above needs at least one link to walk, and this one names none.",
		);
	return [first, ...rest];
}

const ONLY_IF_CHANGED_DESCRIPTION =
	"true saves only when the answer differs from the case's value; on a case this change creates, only a non-blank answer. Refused where CommCare HQ keeps this change in Save to Case.";

const writeInputShape = {
	property: propertyInputSchema,
	value: valueSchema,
	condition: conditionSchema.optional(),
	onlyIfChanged: z
		.literal(true)
		.optional()
		.describe(ONLY_IF_CHANGED_DESCRIPTION),
};

/** Whether an owner is saved only when the worker gives one. */
const ownerOnlyIfChangedInputSchema = z
	.literal(true)
	.optional()
	.describe(
		"true saves owner only when the answer is not blank, since a case keeps its owner apart from the values it compares; a blank answer leaves the owner as it is, or a new case with no owner. Not with the worker or unowned.",
	);

/** Whether a new name is saved only when it differs from the case's. */
const renameOnlyIfChangedInputSchema = z
	.literal(true)
	.optional()
	.describe(
		"true saves the new name only when it differs from the case's name.",
	);

/** A write of `case_name` or `owner_id` saves the name or owner of the case
 *  its `via` reaches; with none, the operation's own name and owner are its
 *  facets (`standardCaseProperties.ts::isReservedCaseOperationWrite`). */
function facetNeedsVia(
	write: {
		readonly property: string;
		readonly via?: readonly RelationStep[];
	},
	ctx: z.RefinementCtx,
): void {
	if (!isReservedCaseOperationWrite(write)) return;
	const verdict = caseOperationWritePropertyVerdict(
		write.property,
		new Set(),
		false,
		true,
	);
	if (verdict.ok) return;
	ctx.addIssue({
		code: "custom",
		path: ["property"],
		message: verdict.userMessage,
	});
}

const writeInputSchema = z
	.strictObject(writeInputShape)
	.superRefine(facetNeedsVia);

/** A write of this form's own case, which alone can save to a case above
 *  it; every other arm's writes keep `writeInputSchema`, whose strict shape
 *  refuses it. */
export const linkedRecordWriteInput = z
	.literal(true)
	.optional()
	.describe(
		"Verify the destination when the form submits. List the connections in order from the selected case, without type qualifiers. Basic forms use parent, host or user. Advanced loads can follow named connections. Each record supplies the next connection and the last record supplies its type.",
	);

const ownWriteInputSchema = z
	.strictObject({
		...writeInputShape,
		fromLinkedRecord: linkedRecordWriteInput,
		via: caseWriteViaInputSchema
			.optional()
			.describe(
				'Save to a linked case on a follow-up or close form. Use parent or host for each step, such as [{"identifier":"parent"}]. A single user step can save through a declared link between ordinary case types on a basic follow-up or close form. A basic single-case follow-up can also use parent then user when both links are unambiguous, the three ordinary case types are distinct, and the form saves through no other link.',
			),
	})
	.superRefine(facetNeedsVia);

const linkInputSchema = z.strictObject({
	identifier: linkIdInputSchema,
	targetType: updateCaseTypeInputSchema,
	target: z
		.discriminatedUnion("kind", [
			operationTargetInputSchema,
			sessionTargetInputSchema,
			expressionTargetInputSchema,
			z
				.strictObject({ kind: z.literal("worker-record") })
				.describe(
					"Connect to the submitting worker’s CommCare record. Use commcare-user as the type for a new connection.",
				),
		])
		.nullable(),
	relationship: z.enum(["child", "extension"]),
	relationshipQuestion: uuidSchema
		.optional()
		.describe(
			"For an eligible Advanced create, a Text, Single choice, Multiple choice or Hidden value outside repeats can decide the link relationship. The value sent must be child or extension. Use child in the relationship field when a question decides it.",
		),
});

/** Only edits can return a saved connection without a type. The planner
 * checks that its identifier and target still match the saved link. */
const editedLinks = z
	.array(
		linkInputSchema.extend({
			targetType: z.union([
				updateCaseTypeInputSchema,
				z
					.literal("")
					.describe(
						"Keep this empty only for the same saved connection without a type.",
					),
			]),
		}),
	)
	.optional();

/** Each write saves to its key, its property on the case its `via` walks
 *  to; two writes of one key in one change save to the same place. */
function uniqueWriteKeys(
	writes:
		| readonly {
				readonly property: string;
				readonly via?: readonly RelationStep[];
		  }[]
		| undefined,
	ctx: z.RefinementCtx,
): void {
	const seen = new Set<string>();
	for (const [index, write] of (writes ?? []).entries()) {
		// Zod runs this refinement even after `min(1)` refuses an empty walk;
		// that write already carries its issue and has no key to compare.
		if (write.via !== undefined && write.via.length === 0) continue;
		const id = caseWriteKeyId({
			property: write.property,
			...(write.via !== undefined && { via: toCaseWriteVia(write.via) }),
		});
		if (seen.has(id)) {
			ctx.addIssue({
				code: "custom",
				path: ["writes", index, "property"],
				message: `"${write.property}" is saved twice to the same case in this change.`,
			});
		}
		seen.add(id);
	}
}

function uniqueMemberNames(
	items: readonly Record<string, unknown>[] | undefined,
	key: string,
	ctx: z.RefinementCtx,
): void {
	const seen = new Set<string>();
	for (const [index, item] of (items ?? []).entries()) {
		const value = item[key];
		if (typeof value !== "string") continue;
		if (seen.has(value)) {
			ctx.addIssue({
				code: "custom",
				path: [index, key],
				message: `"${value}" is used more than once in this operation.`,
			});
		}
		seen.add(value);
	}
}

const retypeInputShape = {
	retype: caseTypeInputSchema.optional(),
	retypeExpression: valueSchema
		.optional()
		.describe(
			"Calculate the case’s new type. Keep caseType as the initial type. Use retype or retypeExpression.",
		),
	retypeCondition: conditionSchema
		.optional()
		.describe(
			"Change the type only when this condition holds. Other effects still run.",
		),
};

function validateRetypeInput(
	value: {
		retype?: string;
		retypeExpression?: unknown;
		retypeCondition?: unknown;
	},
	ctx: z.RefinementCtx,
): void {
	if (value.retype !== undefined && value.retypeExpression !== undefined)
		ctx.addIssue({
			code: "custom",
			path: ["retypeExpression"],
			message: "Choose a named new case type or a calculation.",
		});
	if (
		value.retypeCondition !== undefined &&
		value.retype === undefined &&
		value.retypeExpression === undefined
	)
		ctx.addIssue({
			code: "custom",
			path: ["retypeCondition"],
			message: "Choose a new case type for this condition.",
		});
}

const attributionInputShape = {
	modifiedAt: valueSchema
		.optional()
		.describe(
			"Date and time recorded by this case change. Omit to use the form’s completion time.",
		),
	modifiedBy: valueSchema
		.optional()
		.describe(
			"Worker ID recorded by this case change. Omit to use the submitting worker.",
		),
};

const createOperationInputSchema = z
	.strictObject({
		...attributionInputShape,
		...retypeInputShape,
		id: operationIdInputSchema,
		action: z.literal("create"),
		closeAfter: z
			.literal(true)
			.optional()
			.describe("Close the same case in this change."),
		caseType: z
			.union([
				caseTypeNameInputSchema.refine(
					(value) =>
						value === CASE_CLAIM_CASE_TYPE ||
						!RESERVED_CASE_OPERATION_TYPES.has(value),
					RESERVED_CASE_TYPE_MESSAGE,
				),
				z.literal(""),
			])
			.optional()
			.describe(
				'Use "commcare-case-claim" to claim a case for the worker. Give the claim a host link with relationship "extension" to the case to claim.',
			),
		typeExpression: valueSchema
			.optional()
			.describe(
				"A text expression that supplies the created case's type. Set either caseType or typeExpression.",
			),
		target: newTargetInputSchema,
		condition: conditionSchema.optional(),
		closeCondition: conditionSchema
			.optional()
			.describe(
				"Condition for closing the case. The other effects of this change still run.",
			),
		forEach: z
			.strictObject({ repeat: uuidSchema })
			.optional()
			.describe("Repeat field UUID; omit to run once per submission"),
		name: valueSchema,
		rename: valueSchema.optional(),
		renameCondition: conditionSchema
			.optional()
			.describe(
				"When the new name is saved after creation. Other changes still run.",
			),
		owner: valueSchema.optional(),
		ownerCondition: conditionSchema
			.optional()
			.describe(
				"Assign the chosen owner only when this condition holds. Otherwise use the submitting worker.",
			),
		ownerAfterCreate: z
			.strictObject({
				value: valueSchema,
				condition: conditionSchema.optional(),
			})
			.optional()
			.describe(
				"Change the owner after a fresh case has been created with its initial owner. An optional condition controls the second assignment.",
			),
		ownerOnlyIfChanged: ownerOnlyIfChangedInputSchema,
		writes: z.array(writeInputSchema).optional(),
		links: z.array(linkInputSchema).optional(),
	})
	.superRefine((value, ctx) => {
		validateRetypeInput(value, ctx);
		if (Boolean(value.caseType) === (value.typeExpression !== undefined)) {
			ctx.addIssue({
				code: "custom",
				path: ["typeExpression"],
				message:
					"Use either a named case type or a formula that gives the case type.",
			});
		}
		uniqueWriteKeys(value.writes, ctx);
		uniqueMemberNames(value.links, "identifier", ctx);
	});

const updateOperationInputSchema = z
	.strictObject({
		...attributionInputShape,
		...retypeInputShape,
		id: operationIdInputSchema,
		action: z.literal("update"),
		closeAfter: z
			.literal(true)
			.optional()
			.describe("Close the same case in this change."),
		caseType: updateCaseTypeInputSchema,
		target: updateTargetInputSchema,
		condition: conditionSchema.optional(),
		closeCondition: conditionSchema
			.optional()
			.describe(
				"Condition for closing the case. The other effects of this change still run.",
			),
		forEach: z
			.strictObject({ repeat: uuidSchema })
			.optional()
			.describe("Repeat field UUID; omit to run once per submission"),
		owner: valueSchema.optional(),
		ownerCondition: conditionSchema
			.optional()
			.describe(
				"Assign the selected owner only when this condition holds. Otherwise keep the case's owner.",
			),
		ownerOnlyIfChanged: ownerOnlyIfChangedInputSchema,
		rename: valueSchema.optional(),
		renameCondition: conditionSchema
			.optional()
			.describe("When the new name is saved. Other changes still run."),
		renameOnlyIfChanged: renameOnlyIfChangedInputSchema,
		writes: z
			.array(
				z.union([
					writeInputSchema,
					z.strictObject({
						...writeInputShape,
						fromLinkedRecord: z.literal(true),
						via: caseWriteViaInputSchema,
					}),
				]),
			)
			.optional(),
		links: z.array(linkInputSchema).optional(),
	})
	.superRefine((value, ctx) => {
		validateRetypeInput(value, ctx);
		uniqueWriteKeys(value.writes, ctx);
		uniqueMemberNames(value.links, "identifier", ctx);
	});

const closeOperationInputSchema = z
	.strictObject({
		...attributionInputShape,
		id: operationIdInputSchema,
		action: z.literal("close"),
		caseType: caseTypeInputSchema,
		target: existingTargetInputSchema,
		condition: conditionSchema.optional(),
		closeCondition: conditionSchema
			.optional()
			.describe(
				"Condition for closing the case. The other effects of this change still run.",
			),
		forEach: z
			.strictObject({ repeat: uuidSchema })
			.optional()
			.describe("Repeat field UUID; omit to run once per submission"),
		writes: z.array(writeInputSchema).optional(),
	})
	.superRefine((value, ctx) => {
		uniqueWriteKeys(value.writes, ctx);
	});

/**
 * This form's own case. Its case type is the module's, its target follows
 * the form's type, and whether it runs is the form's open and close
 * conditions, so it names none of them; only `updateCaseOperation` takes it.
 */
export const ownOperationInputSchema = z
	.strictObject({
		...attributionInputShape,
		action: z.literal("own"),
		name: valueSchema.optional(),
		nameOnlyIfChanged: renameOnlyIfChangedInputSchema.describe(
			"true saves the new name only when it differs from the case's name. Not on a registration.",
		),
		owner: valueSchema.optional(),
		ownerOnlyIfChanged: ownerOnlyIfChangedInputSchema,
		writes: z.array(ownWriteInputSchema).optional(),
		links: editedLinks,
	})
	.superRefine((value, ctx) => {
		uniqueWriteKeys(value.writes, ctx);
		uniqueMemberNames(value.links, "identifier", ctx);
	})
	.describe(
		"This form's own case: what the form's type creates, updates or closes. Its case type is the menu's, and its open and close conditions are updateForm's. name is required on a registration.",
	);

/**
 * Facet legality is structural at the author boundary: each action has its own
 * closed schema, so a create with a session target or a close with an owner/link
 * cannot be sent by chat or MCP. A new change is never this form's own case,
 * which comes with the form's type, so the strict union refuses `own` here.
 */
export const caseOperationInputSchema = z.discriminatedUnion("action", [
	createOperationInputSchema,
	updateOperationInputSchema,
	closeOperationInputSchema,
]);

export type CaseOperationInput = z.infer<typeof caseOperationInputSchema>;

/** The edit of an existing change: one of the three arms, or this form's
 *  own case. */
export const caseOperationUpdateInputSchema = z.discriminatedUnion("action", [
	ownOperationInputSchema,
	createOperationInputSchema.safeExtend({ links: editedLinks }),
	updateOperationInputSchema.safeExtend({ links: editedLinks }),
	closeOperationInputSchema,
]);

export type CaseOperationUpdateInput = z.infer<
	typeof caseOperationUpdateInputSchema
>;

/** A path into a case change, by key and list position. */
export type OperationPath = readonly (string | number)[];

/** The object schemas `schema` admits at its top: itself, each arm of a
 *  union, or what an optional or a list holds. */
function objectArms(schema: z.ZodType): readonly z.ZodObject[] {
	if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable)
		return objectArms(schema.unwrap() as z.ZodType);
	if (schema instanceof z.ZodObject) return [schema];
	if (schema instanceof z.ZodUnion)
		return (schema.options as readonly z.ZodType[]).flatMap(objectArms);
	return [];
}

function listElement(schema: z.ZodType): z.ZodType | undefined {
	if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable)
		return listElement(schema.unwrap() as z.ZodType);
	return schema instanceof z.ZodArray
		? (schema.element as z.ZodType)
		: undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The paths in `value` that `schema` has no key for, down to the objects a
 *  change holds directly (its writes, links, target and owner change). */
function unacceptedPaths(
	value: unknown,
	schema: z.ZodType,
	path: OperationPath,
	depth: number,
): OperationPath[] {
	const element = listElement(schema);
	if (Array.isArray(value))
		return element === undefined
			? []
			: value.flatMap((item, index) =>
					unacceptedPaths(item, element, [...path, index], depth),
				);
	const arms = objectArms(schema);
	if (!isRecord(value) || arms.length === 0 || depth > 1) return [];
	const held: OperationPath[] = [];
	for (const [key, child] of Object.entries(value)) {
		if (child === undefined) continue;
		const arm = arms.find((candidate) => Object.hasOwn(candidate.shape, key));
		if (arm === undefined) held.push([...path, key]);
		else
			held.push(
				...unacceptedPaths(
					child,
					arm.shape[key] as z.ZodType,
					[...path, key],
					depth + 1,
				),
			);
	}
	return held;
}

/**
 * The parts of `operation` that `updateCaseOperation`'s input has no place
 * for: facts a change keeps (most from CommCare HQ) that an edit leaves as
 * they are, since the planner starts from the stored change. A read names
 * them apart from the change it can send back. The change's `uuid` is its
 * address and its `placement` is read apart, so neither is listed.
 */
export function readOnlyOperationPaths(
	operation: CaseOperation,
): readonly OperationPath[] {
	const arm = caseOperationUpdateInputSchema.options.find(
		(candidate) => candidate.shape.action.value === operation.action,
	);
	if (arm === undefined) return [];
	const { uuid: _address, placement: _placement, ...body } = operation;
	return unacceptedPaths(body, arm, [], 0);
}

/** The refusal for adding, removing or moving this form's own case. */
export const OWN_CASE_OPERATION_REFUSAL =
	"This form's own case is always its first change, and it goes only with the form's type.";

/** The own case as an edit leaves it: `existing`'s identity with the
 *  input's slots. */
export function resolveOwnCaseOperationInput(
	input: z.infer<typeof ownOperationInputSchema>,
	existing: OwnCaseOperation,
): OwnCaseOperation {
	return caseOperationSchema.parse({
		uuid: existing.uuid,
		id: existing.id,
		action: "own",
		...(input.modifiedAt !== undefined && { modifiedAt: input.modifiedAt }),
		...(input.modifiedBy !== undefined && { modifiedBy: input.modifiedBy }),
		...(input.name !== undefined && { name: input.name }),
		...(input.nameOnlyIfChanged !== undefined && {
			nameOnlyIfChanged: input.nameOnlyIfChanged,
		}),
		...(input.owner !== undefined && { owner: input.owner }),
		...(input.ownerOnlyIfChanged !== undefined && {
			ownerOnlyIfChanged: input.ownerOnlyIfChanged,
		}),
		...(input.writes !== undefined && { writes: input.writes }),
		...(input.links !== undefined && { links: input.links }),
	}) as OwnCaseOperation;
}

export function operationByUuid(
	doc: BlueprintDoc,
	formUuid: Uuid,
	uuid: Uuid,
): CaseOperation | undefined {
	return (doc.forms[formUuid]?.caseOperations ?? []).find(
		(operation) => operation.uuid === uuid,
	);
}

export function resolveCaseOperationInput(
	input: CaseOperationInput,
	uuid: Uuid,
): z.output<typeof caseOperationSchema> {
	const common = {
		uuid,
		id: input.id,
		caseType: input.caseType ?? "",
		...(input.modifiedAt !== undefined && { modifiedAt: input.modifiedAt }),
		...(input.modifiedBy !== undefined && { modifiedBy: input.modifiedBy }),
		...(input.condition !== undefined && { condition: input.condition }),
		...(input.action !== "close" && {
			...(input.retype !== undefined && { retype: input.retype }),
			...(input.retypeExpression !== undefined && {
				retypeExpression: input.retypeExpression,
			}),
			...(input.retypeCondition !== undefined && {
				retypeCondition: input.retypeCondition,
			}),
		}),
		...(input.closeCondition !== undefined && {
			closeCondition: input.closeCondition,
		}),
		...(input.forEach !== undefined && { forEach: input.forEach }),
		...(input.writes !== undefined && { writes: input.writes }),
	};
	switch (input.action) {
		case "create":
			return caseOperationSchema.parse({
				...common,
				action: "create",
				...(input.typeExpression !== undefined && {
					typeExpression: input.typeExpression,
				}),
				...(input.closeAfter === true && { closeAfter: true }),
				target: input.target,
				name: input.name,
				...(input.rename !== undefined && { rename: input.rename }),
				...(input.renameCondition !== undefined && {
					renameCondition: input.renameCondition,
				}),
				...(input.owner !== undefined && { owner: input.owner }),
				...(input.ownerCondition !== undefined && {
					ownerCondition: input.ownerCondition,
				}),
				...(input.ownerAfterCreate !== undefined && {
					ownerAfterCreate: input.ownerAfterCreate,
				}),
				...(input.ownerOnlyIfChanged !== undefined && {
					ownerOnlyIfChanged: input.ownerOnlyIfChanged,
				}),
				...(input.links !== undefined && { links: input.links }),
			});
		case "update":
			return caseOperationSchema.parse({
				...common,
				action: "update",
				...(input.closeAfter === true && { closeAfter: true }),
				target: input.target,
				...(input.owner !== undefined && { owner: input.owner }),
				...(input.ownerCondition !== undefined && {
					ownerCondition: input.ownerCondition,
				}),
				...(input.ownerOnlyIfChanged !== undefined && {
					ownerOnlyIfChanged: input.ownerOnlyIfChanged,
				}),
				...(input.rename !== undefined && { rename: input.rename }),
				...(input.renameCondition !== undefined && {
					renameCondition: input.renameCondition,
				}),
				...(input.renameOnlyIfChanged !== undefined && {
					renameOnlyIfChanged: input.renameOnlyIfChanged,
				}),
				...(input.links !== undefined && { links: input.links }),
			});
		case "close":
			return caseOperationSchema.parse({
				...common,
				action: "close",
				target: input.target,
			});
	}
}

/** A form's case changes in the order they run, this form's own case
 *  first. */
export function projectedCaseOperations(
	doc: BlueprintDoc,
	formUuid: Uuid,
): readonly CaseOperation[] {
	const operations = orderedCaseOperations(doc.forms[formUuid] ?? {});
	return [
		...operations
			.filter((operation) => operation.action === "own")
			.map((operation) => operationWithSharedLookups(doc, formUuid, operation)),
		...operations.filter((operation) => operation.action !== "own"),
	];
}

export function operationIdRejection(
	formOperations: readonly CaseOperation[],
	proposed: string,
	excludeUuid?: Uuid,
): string | undefined {
	const taken = new Set(
		formOperations
			.filter((operation) => operation.uuid !== excludeUuid)
			.map((operation) => operation.id),
	);
	const verdict = caseOperationIdVerdict(proposed, taken);
	return verdict.ok ? undefined : verdict.userMessage;
}

export function dependentOperationNames(
	doc: BlueprintDoc,
	formUuid: Uuid,
	uuids: readonly Uuid[],
): string {
	const ids = uuids.map(
		(uuid) =>
			doc.forms[formUuid]?.caseOperations?.find(
				(operation) => operation.uuid === uuid,
			)?.id ?? "another operation",
	);
	return ids.map((id) => `"${id}"`).join(", ");
}
