import { z } from "zod";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { formContentUuid } from "@/lib/domain/formEntryCases";
import { expressionSlotValues } from "@/lib/domain/referenceSlots";

const path = z.string().min(1);
const answer = z.strictObject({
	path,
	value: z.string(),
	androidApp: path.optional(),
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
]);

const observation = z.strictObject({
	name: z.enum(["now", "today", "random", "uuid", "encrypt-iv"]),
	value: z.union([z.number(), z.string()]),
});

export const formWorkerHistorySchema = z.strictObject({
	actions: z.array(action),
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

/** Capture worker actions only when a case change consumes a numeric Hidden
 * Value. Other forms keep the existing submission payload. */
export function formNeedsWorkerHistory(
	doc: BlueprintDoc,
	entry: Uuid,
): boolean {
	const form = formContentUuid(doc, entry);
	const fields = formExpressionFacts(doc, form)?.fields;
	if (!fields) return false;
	return expressionSlotValues(doc, { entity: "form", uuid: form }).some(
		({ ref, expression }) => {
			if (
				!ref.slot.startsWith("case_operation_") &&
				ref.slot !== "form_open_condition" &&
				ref.slot !== "form_close_condition"
			)
				return false;
			let needed = false;
			walkExpressionTerms(expression, (term) => {
				if (term.kind !== "field") return;
				const field = fields.get(term.uuid);
				if (
					field?.hiddenValueSource !== undefined &&
					(field.type === "decimal" || field.type === "int")
				)
					needed = true;
			});
			return needed;
		},
	);
}
