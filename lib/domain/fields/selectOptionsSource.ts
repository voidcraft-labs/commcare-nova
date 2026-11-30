import { z } from "zod";
import { authoredCasePropertyNameSchema } from "../casePropertyName";
import {
	caseTypeNameSchema,
	conditionSchema,
	type Expression,
	formLogicSchema,
} from "../expression/types";
import {
	type LookupOptionsSource,
	lookupOptionsSourceSchema,
} from "../lookupCarriers";
import { CASE_NODE_ATTRIBUTE_PROPERTIES } from "../standardCaseProperties";
import { type SelectOption, selectOptionSchema } from "./base";

export const inlineOptionsSourceSchema = z.strictObject({
	kind: z.literal("inline"),
	options: z.array(selectOptionSchema).min(1),
});

/** Choices read the worker's available records; their values are case identities. */
export const caseOptionsSourceSchema = z.strictObject({
	kind: z.literal("cases"),
	caseType: caseTypeNameSchema,
	labelProperty: authoredCasePropertyNameSchema.describe(
		"Property name must use Nova's canonical case-property vocabulary.",
	),
	sortProperty: authoredCasePropertyNameSchema
		.optional()
		.describe(
			"Order choices by this record property's text. Omit to keep the device's record order.",
		),
	filter: conditionSchema.optional(),
});
export type CaseOptionsSource = z.infer<typeof caseOptionsSourceSchema>;
z.globalRegistry.add(caseOptionsSourceSchema, { id: "CaseOptionsSource" });

const storedCaseMatchText = z
	.string()
	.min(1)
	.refine(
		(text) =>
			!/[^\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(text) &&
			!(text.includes("'") && text.includes('"')),
		"Enter text that can be carried as one value.",
	);

const storedCaseMatchProperty = authoredCasePropertyNameSchema.refine(
	(property) => !CASE_NODE_ATTRIBUTE_PROPERTIES.has(property),
	"Use a case property to filter the restored records.",
);

export const availableCasePropertyMatchSchema = z
	.strictObject({
		property: storedCaseMatchProperty,
		text: storedCaseMatchText,
		alternateText: storedCaseMatchText
			.optional()
			.describe("Match this second exact stored value."),
		alternateProperty: storedCaseMatchProperty
			.optional()
			.describe("Use this different property for the alternate stored value."),
		requireBoth: z
			.literal(true)
			.optional()
			.describe(
				"Require both stored values. Set the second value and a different property for it.",
			),
	})
	.refine(
		(match) =>
			match.alternateProperty === undefined ||
			(match.alternateText !== undefined &&
				match.alternateProperty !== match.property),
		{
			path: ["alternateProperty"],
			message: "Choose a different property and enter its stored value.",
		},
	)
	.refine(
		(match) =>
			!match.requireBoth ||
			(match.alternateProperty !== undefined &&
				match.alternateText !== undefined),
		{
			path: ["requireBoth"],
			message:
				"Choose a different case property and enter its stored value to require both matches.",
		},
	);

/** Names and opaque IDs from the worker's whole restored case database. */
export const availableCasesOptionsSourceSchema = z.strictObject({
	kind: z.literal("available-cases"),
	labelProperty: authoredCasePropertyNameSchema.optional(),
	sortProperty: authoredCasePropertyNameSchema.optional(),
	propertyMatch: availableCasePropertyMatchSchema.optional(),
	status: z
		.enum(["open", "closed"])
		.optional()
		.describe(
			"Offer only open or only closed records. Omit to include both in the worker’s restore.",
		),
});
export type AvailableCasesOptionsSource = z.infer<
	typeof availableCasesOptionsSourceSchema
>;
export type DeviceCaseOptionsSource =
	| CaseOptionsSource
	| AvailableCasesOptionsSource;

/** A worker's choice rows and the expressions read in each candidate row.
 * The source query carries the instance and its project identities. */
export const queriedOptionsSourceSchema = z.strictObject({
	kind: z.literal("query"),
	rows: formLogicSchema,
	rowLabel: formLogicSchema,
	rowValue: formLogicSchema,
	rowSort: formLogicSchema.optional(),
});
export type QueriedOptionsSource = z.infer<typeof queriedOptionsSourceSchema>;

export const selectOptionsSourceSchema = z.discriminatedUnion("kind", [
	inlineOptionsSourceSchema,
	lookupOptionsSourceSchema,
	caseOptionsSourceSchema,
	availableCasesOptionsSourceSchema,
	queriedOptionsSourceSchema,
]);

export type InlineOptionsSource = z.infer<typeof inlineOptionsSourceSchema>;
export type SelectOptionsSource = z.infer<typeof selectOptionsSourceSchema>;

export function inlineOptionsOf(
	source: SelectOptionsSource,
): readonly SelectOption[] | undefined {
	return source.kind === "inline" ? source.options : undefined;
}

z.globalRegistry.add(selectOptionsSourceSchema, { id: "SelectOptionsSource" });

export function isDeviceCaseOptionsSource(
	source: SelectOptionsSource,
): source is DeviceCaseOptionsSource {
	return source.kind === "cases" || source.kind === "available-cases";
}

/** The Project columns supplying a question's displayed and stored choices.
 * Row selection is evaluated independently, including for a queried source. */
export function choiceTableColumns(
	source: SelectOptionsSource,
): LookupOptionsSource | undefined {
	if (source.kind === "lookup") return source;
	if (source.kind !== "query" || source.rows.kind !== "table-rows")
		return undefined;
	const { tableId } = source.rows;
	const column = (expression: Expression | undefined) => {
		let read = expression;
		while (read?.kind === "filtered-nodes") read = read.of;
		return read?.kind === "term" &&
			read.term.kind === "table-column" &&
			read.term.tableId === tableId
			? read.term.columnId
			: undefined;
	};
	const valueColumnId = column(source.rowValue);
	const labelColumnId = column(source.rowLabel);
	const sortColumnId = column(source.rowSort);
	if (!valueColumnId || !labelColumnId) return undefined;
	return {
		kind: "lookup",
		tableId,
		valueColumnId,
		labelColumnId,
		...(sortColumnId && { sortColumnId }),
	};
}

export function choiceSourceExpressions(
	source: SelectOptionsSource,
): readonly Expression[] {
	if (source.kind === "query") {
		const { rows, rowLabel, rowValue, rowSort } = source;
		return rowSort === undefined
			? [rows, rowLabel, rowValue]
			: [rows, rowLabel, rowValue, rowSort];
	}
	const filter = optionsSourceFilter(source);
	return filter === undefined ? [] : [filter];
}

export function optionsSourceFilter(
	source: SelectOptionsSource,
): Expression | undefined {
	return "filter" in source ? source.filter : undefined;
}
