import { z } from "zod";
import {
	type BlueprintDoc,
	caseWriteValueField,
	type Form,
	isSavedCaseMetadataWrite,
	type Uuid,
} from "@/lib/domain";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { visitAssignmentOutputs } from "@/lib/domain/expression/typeChecker";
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

/** A calculated Hidden Value on a marked update leaf can produce a
 * date on one visit and text on another, even under a date and time
 * bind. Only its actual answer class determines what the leaf sends. */
export function savedCalculationSources(
	doc: BlueprintDoc,
	form: Form,
): Set<Uuid> {
	const sources = new Set<Uuid>();
	for (const operation of form.caseOperations ?? []) {
		for (const write of operation.writes ?? []) {
			if (!isSavedCaseMetadataWrite(write)) continue;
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

/** Recording and replay agree on which answers need a worker history. */
export function caseCalculationRoots(
	doc: BlueprintDoc,
	form: Form,
	consumedFields: ReadonlySet<Uuid>,
): Uuid[] {
	const fields = formExpressionFacts(doc, form.uuid)?.fields;
	const saved = savedCalculationSources(doc, form);
	return [...consumedFields].filter((uuid) => {
		const field = fields?.get(uuid);
		return (
			saved.has(uuid) ||
			(field?.kind === "hidden" &&
				(field.type === "decimal" || field.type === "int"))
		);
	});
}

/** Other forms keep the existing submission payload. */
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
	return caseCalculationRoots(doc, form, references).length > 0;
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
