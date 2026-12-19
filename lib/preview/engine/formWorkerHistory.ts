import { z } from "zod";
import {
	type BlueprintDoc,
	caseWriteValueField,
	type Expression,
	type Form,
	isSavedCaseMetadataWrite,
	type Uuid,
} from "@/lib/domain";
import {
	formCaseWriteViews,
	rawCaseFacetSlot,
} from "@/lib/domain/caseWriteViews";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import { caseWriteNumberText } from "@/lib/domain/expression/caseWriteNumberText";
import {
	type ExpressionContext,
	formExpressionFacts,
	slotContext,
} from "@/lib/domain/expression/context";
import {
	typeOf,
	visitAssignmentOutputs,
} from "@/lib/domain/expression/typeChecker";
import { isFormCaseEffectRead } from "@/lib/domain/expression/types";
import { FUNCTION_REGISTRY } from "@/lib/domain/expressionFunctions";
import { fieldValueType } from "@/lib/domain/fieldValueType";
import { formContentUuid } from "@/lib/domain/formEntryCases";
import { operationFormFieldRefs } from "./caseOperationInputs";

const path = z.string().min(1);
const answer = z.strictObject({
	path,
	value: z.string(),
	keepPrefix: z.int().positive().optional(),
	keepSuffix: z.int().positive().optional(),
	androidApp: path.optional(),
	widgetTime: z.int().min(0).optional(),
	// Zero-based Web Apps case rows in answer order, captured on selection
	// before an earlier request can change which rows are displayed.
	choicePositions: z.array(z.int().nonnegative()).min(1).optional(),
});

const action = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("answers"), answers: z.array(answer) }),
	z.strictObject({ kind: z.literal("repeat-added"), path }),
	z.strictObject({
		kind: z.literal("repeat-removed"),
		path,
		index: z.int().nonnegative(),
	}),
	z.strictObject({ kind: z.literal("screen-opened"), path }),
	z.strictObject({ kind: z.literal("repeat-prompt-opened"), path }),
	z.strictObject({ kind: z.literal("section-opened"), section: z.uuid() }),
	z.strictObject({ kind: z.literal("screen-answers-saved") }),
	z.strictObject({ kind: z.literal("screen-validated"), path }),
	z.strictObject({ kind: z.literal("section-validated"), section: z.uuid() }),
	z.strictObject({ kind: z.literal("form-validated") }),
	z.strictObject({ kind: z.literal("submit-prepared") }),
	z.strictObject({
		kind: z.literal("resumed"),
		preserveAllValues: z.boolean(),
	}),
]);

const observation = z.strictObject({
	name: z.enum(["now", "today", "random", "uuid", "encrypt-iv"]),
	value: z.union([z.number(), z.string()]),
});

export const formWorkerHistorySchema = z.strictObject({
	actions: z.array(action),
	widgetClocks: z
		.array(
			z.strictObject({
				step: z.int().nonnegative(),
				value: z.int().min(0),
			}),
		)
		.optional(),
	reads: z.array(
		z.strictObject({
			step: z.int().nonnegative(),
			path,
			source: z.string(),
			values: z.array(observation).min(1),
		}),
	),
});

export type FormWorkerHistory = z.infer<typeof formWorkerHistorySchema>;
export type FormWorkerAction = FormWorkerHistory["actions"][number];
export type FormWorkerAnswer = z.infer<typeof answer>;

/** A case change can compare, format or copy a Hidden Value before any
 * numeric conversion. Even a text destination can hold a Boolean, number or string
 * depending on the branch that ran. The submitted spelling cannot tell us
 * which. Follow returned values, including copies through other calculations,
 * without enrolling a text result just because its condition uses numbers. */
export function caseCalculationRoots(
	doc: BlueprintDoc,
	formUuid: Uuid,
	consumedFields: ReadonlySet<Uuid>,
): ReadonlySet<Uuid> {
	const form = formExpressionFacts(doc, formUuid);
	const roots = new Set<Uuid>();
	if (!form) return roots;
	const { fields } = form;
	const saved = savedCalculationSources(doc, doc.forms[formUuid]);
	const requiresReplay = new Map<Uuid, boolean>();
	const requiresDayReplay = new Map<Uuid, boolean>();
	// A copy can inherit a timestamp's inferred type while Core wraps
	// the answer as a day. Only the receiving bind keeps the clock.
	const clockBinds = new Map<Uuid, boolean>();
	let views: ReturnType<typeof formCaseWriteViews> | undefined;
	const keepsClock = (uuid: Uuid) => {
		const known = clockBinds.get(uuid);
		if (known !== undefined) return known;
		views ??= formCaseWriteViews(doc, formUuid);
		const clock =
			fieldValueType(
				doc.fields[uuid],
				effectiveCaseTypes(doc),
				views.get(uuid) ?? [],
			) === "datetime";
		clockBinds.set(uuid, clock);
		return clock;
	};
	const needsAnswerClass = (uuid: Uuid, copiedAsDay = false): boolean => {
		const field = fields.get(uuid);
		if (field?.held === "number" || field?.held === "boolean") return true;
		if (field?.hiddenValueSource !== "calculate") return false;
		// A Hidden Value bound as a timestamp may also supply a day
		// through another calculation. Keep the two uses independent
		// and visit each at most once, even through a chain of copies.
		const dayText =
			copiedAsDay ||
			((field.type === "date" || field.held === "date") && !keepsClock(uuid));
		const cache = dayText ? requiresDayReplay : requiresReplay;
		const cached = cache.get(uuid);
		if (cached !== undefined) return cached;
		cache.set(uuid, false);
		const ref = { entity: "field", uuid, slot: "calculate" } as const;
		const calculation = form.expressionAt(ref);
		if (!calculation) return false;
		// A day calculation can share a date-and-time bind with text.
		// Replay that choice before projecting the worker's local day.
		const ambiguousClock = () => field.held !== "date" && keepsClock(uuid);
		let context: ExpressionContext | undefined;
		let found = false;
		const inspect = (value: Expression) => {
			visitAssignmentOutputs(value, [], (output) => {
				if (found) return;
				if (output.kind === "term" && output.term.kind === "field") {
					const source = fields.get(output.term.uuid);
					found =
						needsAnswerClass(output.term.uuid, dayText) ||
						(source?.held === "date" &&
							(ambiguousClock() ||
								(dayText && source.hiddenValueSource !== "calculate")));
					return;
				}
				if (output.kind === "term" && output.term.kind === "form-node") {
					// Copying an untyped case leaf preserves the class Core
					// wrapped for the write. That includes an unformatted
					// name, owner or reference to another case.
					const { node } = output.term;
					if (node.kind === "form-case-effect") {
						const facet = node.facet;
						if (facet.role === "property") {
							found = true;
							return;
						}
						const source = doc.forms[formUuid]?.caseOperations?.find(
							(operation) => operation.uuid === node.operation,
						);
						if (source && rawCaseFacetSlot(doc, formUuid, source, facet)) {
							found = true;
							return;
						}
					} else if (
						node.kind === "form-child-path" ||
						isFormCaseEffectRead(node)
					) {
						// A wildcard can select a typed child at runtime. Its
						// declared result cannot tell us which answer was copied.
						found = true;
						return;
					}
				}
				if (output.kind === "call") {
					const pass = FUNCTION_REGISTRY.get(output.fn)?.passThrough;
					if (pass) {
						for (const index of pass(output.args.length))
							inspect(output.args[index]);
						return;
					}
				}
				// DateData can submit a year outside four digits. A direct
				// reading of the current clock needs no history for that.
				const variableDay =
					dayText && output.kind !== "today" && output.kind !== "now";
				// The whole calculation already has its class in the form
				// facts. Only its alternatives need typing individually.
				if (output === calculation) {
					found = variableDay;
					return;
				}
				context ??= slotContext(doc, ref, new Map());
				const held = context && typeOf(output, context)?.held;
				const scalar = typeof held === "object" ? held.nodes : held;
				found =
					scalar === "number" ||
					scalar === "boolean" ||
					(scalar === "date" && (variableDay || ambiguousClock()));
			});
		};
		inspect(calculation);
		cache.set(uuid, found);
		return found;
	};
	for (const uuid of consumedFields) {
		const field = fields.get(uuid);
		if (
			field?.kind === "hidden" &&
			(saved.has(uuid) ||
				field.type === "decimal" ||
				field.type === "int" ||
				needsAnswerClass(uuid))
		)
			roots.add(uuid);
	}
	for (const operation of doc.forms[formUuid].caseOperations ?? []) {
		for (const write of operation.writes ?? []) {
			const calculation = caseWriteNumberText(
				write.value,
				(uuid) => fields.get(uuid)?.type,
			);
			if (!calculation) continue;
			for (const uuid of calculation.answers)
				if (consumedFields.has(uuid) && fields.get(uuid)?.kind === "hidden")
					roots.add(uuid);
		}
	}
	return roots;
}

/** A marked ordinary update copies a calculated Hidden Value directly.
 * A saved metadata update can also select one in a branch. Both need
 * the actual answer class even under a date and time bind. */
export function savedCalculationSources(
	doc: BlueprintDoc,
	form: Form,
): Set<Uuid> {
	const sources = new Set<Uuid>();
	for (const operation of form.caseOperations ?? []) {
		for (const write of operation.writes ?? []) {
			if (!write.untypedAnswer && !isSavedCaseMetadataWrite(write)) continue;
			visitAssignmentOutputs(write.value, [], (output) => {
				const read = caseWriteValueField(output);
				if (read?.link !== false) return;
				const field = doc.fields[read.field];
				if (field?.kind === "hidden" && field.calculate !== undefined)
					sources.add(read.field);
			});
		}
	}
	return sources;
}

/** Record exactly the forms whose Hidden Values need submission replay. */
export function formNeedsWorkerHistory(
	doc: BlueprintDoc,
	entry: Uuid,
): boolean {
	const form = doc.forms[formContentUuid(doc, entry)];
	if (!form) return false;
	const ownConditions = [form.openCondition, form.closeCondition].filter(
		(condition) => condition !== undefined,
	);
	const references = operationFormFieldRefs(
		form.caseOperations ?? [],
		"all",
		ownConditions,
	);
	return caseCalculationRoots(doc, form.uuid, references).size > 0;
}

/** Keep raw input history linear in what the worker typed. The same paths
 * can be reused after a row is removed, so the dictionary describes the
 * previous transmitted input at a path rather than a repeat row’s identity. */
export function encodeWorkerAnswer(
	previous: string | undefined,
	answer: FormWorkerAnswer,
): FormWorkerAnswer {
	if (previous === undefined) return answer;
	const maximum = Math.min(previous.length, answer.value.length);
	let keepPrefix = 0;
	while (
		keepPrefix < maximum &&
		previous[keepPrefix] === answer.value[keepPrefix]
	)
		keepPrefix++;
	let keepSuffix = 0;
	while (
		keepPrefix + keepSuffix < maximum &&
		previous[previous.length - keepSuffix - 1] ===
			answer.value[answer.value.length - keepSuffix - 1]
	)
		keepSuffix++;
	// A short common edge costs less to carry as text than as a field.
	if (keepPrefix < 18) keepPrefix = 0;
	if (keepSuffix < 18) keepSuffix = 0;
	if (keepPrefix + keepSuffix === 0) return answer;
	return {
		...answer,
		...(keepPrefix && { keepPrefix }),
		...(keepSuffix && { keepSuffix }),
		value: answer.value.slice(keepPrefix, answer.value.length - keepSuffix),
	};
}

export function decodeWorkerAnswer(
	previous: string | undefined,
	answer: FormWorkerAnswer,
): FormWorkerAnswer | undefined {
	if (answer.keepPrefix === undefined && answer.keepSuffix === undefined)
		return answer;
	const { keepPrefix = 0, keepSuffix = 0, ...raw } = answer;
	if (previous === undefined || keepPrefix + keepSuffix > previous.length)
		return undefined;
	return {
		...raw,
		value:
			previous.slice(0, keepPrefix) +
			answer.value +
			previous.slice(previous.length - keepSuffix),
	};
}
