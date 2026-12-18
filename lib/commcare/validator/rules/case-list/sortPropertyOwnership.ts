/**
 * Rule: every order rule orders the list as authored, which CommCare HQ's
 * build guarantees only where no two rules share a join text and no rule
 * lands on a column that orders differently.
 *
 * HQ joins a sort element to a column by the column's `field` text and
 * nothing else. It keeps the joined elements in one dict keyed by that text,
 * a later element replacing an earlier one
 * (`corehq/apps/app_manager/util.py::get_sort_and_sort_only_columns`), and
 * gives each to the FIRST column with that text
 * (`suite_xml/sections/details.py::get_detail_column_infos`). So two shapes
 * have no spelling HQ's build can hold:
 *
 *   - `same-value`: two order rules whose elements have one join text (one
 *     property name, one `@<name>`, or one expression text). Only the later
 *     survives on HQ's build, while a downloaded app and Preview follow
 *     both. The finding is on the later rule in priority order.
 *   - `first-column-differs`: an element that lands on an earlier column
 *     whose sort key differs from the key the authored column would have
 *     under the rule (a plain column after an ID mapping over its property,
 *     a hidden column after an image map over it, a property that a
 *     calculated column prints bare).
 *
 * Where the join lands on another column with the SAME key (a hidden order
 * carrier after a shown plain column over one property), every runtime
 * orders as authored and nothing is refused.
 *
 * The rule reads the order plan's join texts and keys
 * (`lib/domain/caseListOrder.ts::caseListOrderPlan`), never wire text, and
 * builds the plan with the options every reader shares, with media on: whether
 * a document is admitted cannot depend on an export option. Columns are
 * counted in stored order.
 */

import {
	type BlueprintDoc,
	type CaseListOrderPlan,
	type CaseListShortField,
	type Column,
	caseListColumnValueType,
	caseListOrderPlan,
	caseListSortKeysMatch,
	distanceComparisonAdmits,
	type Module,
	type Uuid,
} from "@/lib/domain";
import {
	type Expression,
	type ExpressionContext,
	type ScalarType,
	scalarDataType,
	slotContext,
	typeOf,
	visitColumnOutputs,
} from "@/lib/domain/expression";
import { distanceTextAdmits } from "@/lib/domain/expression/coordinateText";
import { openJdk17DoubleToString } from "@/lib/domain/expression/openJdk17DoubleString";
import { caseListOrderOptions } from "../../../suite/case-list/orderPlanOptions";
import { type ValidationError, validationError } from "../../errors";
import type { LookupTypeIndex } from "../../lookupTypeContext";
import {
	caseListColumnLabel,
	describeColumn,
	validationContextFor,
} from "./shared";

/** The exact text of literals joined by concat or wrapped in string.
 * A case read or any other calculation leaves the text unknown. Core's
 * XPathJoinFunc and XPathStringFunc both use FunctionUtils.toString. */
function fixedDistanceText(expression: Expression): string | undefined {
	if (expression.kind === "concat") {
		const parts: string[] = [];
		for (const part of expression.parts) {
			const text = fixedDistanceText(part);
			if (text === undefined) return;
			parts.push(text);
		}
		return parts.join("");
	}
	if (
		expression.kind === "call" &&
		expression.fn === "string" &&
		expression.args.length === 1
	)
		return fixedDistanceText(expression.args[0]);
	if (expression.kind === "match-all") return "true";
	if (expression.kind === "match-none") return "false";

	let leaf: Expression = expression;
	let sign = 1;
	while (leaf.kind === "negate") {
		sign = -sign;
		leaf = leaf.value;
	}
	if (leaf.kind !== "term" || leaf.term.kind !== "literal") return;
	const value = leaf.term.value;
	if (typeof value !== "number")
		return expression.kind === "negate" ? undefined : String(value ?? "");

	// Java narrows toward zero to a signed int before comparing. A decimal
	// can introduce an exponent where JavaScript would print plain digits.
	const number = sign * value;
	const whole = Math.max(-2147483648, Math.min(2147483647, Math.trunc(number)));
	return Math.abs(number - whole) < 1e-12
		? String(whole)
		: openJdk17DoubleToString(number);
}

/** Core compares the selected value, before any conversion to display text.
 * A text property may hold coordinates. A number or a Boolean on another
 * branch cannot. Check the outputs, never the guard or switch subject. */
export function invalidMixedDistanceResult(
	expression: Expression,
	ctx: ExpressionContext,
): ScalarType | "invalid-coordinates" | undefined {
	if (!typeOf(expression, ctx)?.mixedColumnOutput) return;
	let failure: ScalarType | "invalid-coordinates" | undefined;
	visitColumnOutputs(expression, (output, possiblyBlank) => {
		if (failure !== undefined) return;
		const text = fixedDistanceText(output);
		if (!text) possiblyBlank?.();
		if (text === "") return;
		const type = scalarDataType(typeOf(output, ctx)?.data);
		if (!distanceComparisonAdmits(type)) {
			failure = type;
			return;
		}
		if (text !== undefined && !distanceTextAdmits(text))
			failure = "invalid-coordinates";
	});
	return failure;
}

function invalidDistanceResult(
	doc: BlueprintDoc,
	uuid: Uuid,
	column: Extract<Column, { kind: "calculated" }>,
	lookupTables?: LookupTypeIndex,
): ScalarType | "invalid-coordinates" | undefined {
	function invalid(expression: Expression, branch?: "search-result") {
		const ctx = slotContext(
			doc,
			{
				entity: "module",
				uuid,
				slot: "case_list_column_expression",
				member: { columnUuid: column.uuid, ...(branch && { branch }) },
			},
			lookupTables,
		);
		return ctx && invalidMixedDistanceResult(expression, ctx);
	}
	const result = column.searchResultCalculation;
	return (
		(result?.searchOnly ? undefined : invalid(column.expression)) ??
		(result && invalid(result.expression, "search-result"))
	);
}

export function sortPropertyOwnership(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
	lookupTables?: LookupTypeIndex,
): ValidationError[] {
	const config = mod.caseListConfig;
	if (config === undefined) return [];
	const columns = config.columns;
	if (!columns.some((column) => column.sort !== undefined)) return [];

	const caseProperties =
		validationContextFor(doc).augmentedCaseTypes.find(
			(caseType) => caseType.name === mod.caseType,
		)?.properties ?? [];
	const options = caseListOrderOptions(mod, doc, true);
	const plan = caseListOrderPlan(config, caseProperties, options);

	const indexByUuid = new Map(
		columns.map((column, index) => [column.uuid, index] as const),
	);
	const location = { moduleUuid, moduleName: mod.name };
	const errors: ValidationError[] = [];

	/* An authored comparison is the author's choice and stays theirs while
	 * the field's own comparison comes to agree with it (a property later
	 * typed int under an integer rule) or a display format takes the order
	 * over (a property that gains options): neither is a wrong thing, and
	 * refusing it would refuse an edit to the property instead. What no
	 * runtime can order is distance over a value that holds no location:
	 * Core's `distance()` throws on any value but two numbers. */
	for (const rule of plan.authored) {
		const column = columns[indexByUuid.get(rule.column) ?? -1];
		if (column?.sort?.comparator !== "distance") continue;
		const landing = landingField(plan, rule.landsOn);
		const translated =
			landing?.key?.kind === "distance-calculated" && landing.key.unbound;
		const invalid =
			!translated && column.kind === "calculated"
				? invalidDistanceResult(doc, moduleUuid, column, lookupTables)
				: undefined;
		const valueType = translated
			? undefined
			: (invalid ?? caseListColumnValueType(column, caseProperties, options));
		if (
			!translated &&
			valueType !== "invalid-coordinates" &&
			distanceComparisonAdmits(valueType)
		)
			continue;
		const columnIndex = indexByUuid.get(column.uuid) ?? -1;
		errors.push(
			validationError(
				"CASE_LIST_DISTANCE_NEEDS_LOCATION",
				"module",
				translated
					? `The order rule on ${describeColumn(column, columnIndex)} in module "${mod.name}" orders by distance, but that column shows translated labels. Choose a column that holds a location to put nearby cases first.`
					: valueType === "invalid-coordinates"
						? `The calculation for ${describeColumn(column, columnIndex)} in module "${mod.name}" can return text that distance ordering cannot read as coordinates. You can return a location or a blank instead.`
						: `The order rule on ${describeColumn(column, columnIndex)} in module "${mod.name}" orders by distance, but that column can hold ${valueType} values. Choose a column that holds a location to put nearby cases first.`,
				location,
				{
					...columnDetails(column, columnIndex),
					columnLabel: caseListColumnLabel(column),
					shape: translated ? "translated-labels" : "not-a-location",
					...(valueType !== undefined && { valueType }),
				},
			),
		);
	}

	// (a) one join text, two rules: the first in rule order keeps it.
	const firstByJoinText = new Map<string, Uuid>();
	const sameValue = new Set<Uuid>();
	for (const rule of plan.authored) {
		// HQ keeps distinct positional keys even when they address the same
		// raw XPath. Named tiles expose the result of that join in Preview.
		if (config.tile?.namedSlots && rule.element.kind === "positional") continue;
		const first = firstByJoinText.get(rule.joinText);
		if (first === undefined) {
			firstByJoinText.set(rule.joinText, rule.column);
			continue;
		}
		sameValue.add(rule.column);
		const columnIndex = indexByUuid.get(rule.column);
		const otherIndex = indexByUuid.get(first);
		if (columnIndex === undefined || otherIndex === undefined) continue;
		const column = columns[columnIndex];
		const other = columns[otherIndex];
		errors.push(
			validationError(
				"CASE_LIST_SORT_PROPERTY_AMBIGUOUS",
				"module",
				`Module "${mod.name}" has two order rules over one value, on ${describeColumn(other, otherIndex)} and on ${describeColumn(column, columnIndex)}. CommCare keeps one order rule for each value, so only one of them would order the list. Remove the sort from one of the two columns.`,
				location,
				{
					...columnDetails(column, columnIndex),
					shape: "same-value",
					otherUuid: other.uuid,
					otherLabel: caseListColumnLabel(other),
				},
			),
		);
	}

	// (b) a rule that lands on an earlier field that orders differently.
	for (const rule of plan.authored) {
		if (sameValue.has(rule.column)) continue;
		const landing = landingField(plan, rule.landsOn);
		if (landing === undefined || landing.column.uuid === rule.column) continue;
		const first = landing.column;
		// A named tile keeps positional sort elements on the stored column.
		// HQ and Preview both apply the comparison to the field it lands on.
		if (config.tile?.namedSlots && rule.element.kind === "positional") continue;
		if (
			landing.key !== undefined &&
			caseListSortKeysMatch(
				plan,
				columns,
				rule.ownKey,
				landing.key,
				options.expressionText,
			)
		) {
			continue;
		}
		const columnIndex = indexByUuid.get(rule.column);
		const firstIndex = indexByUuid.get(first.uuid);
		if (columnIndex === undefined || firstIndex === undefined) continue;
		const column = columns[columnIndex];
		errors.push(
			validationError(
				"CASE_LIST_SORT_PROPERTY_AMBIGUOUS",
				"module",
				`The order rule on ${describeColumn(column, columnIndex)} in module "${mod.name}" would go to ${describeColumn(first, firstIndex)}: CommCare gives an order rule to the first column with the same value, and that column orders differently. Put the sort on ${describeColumn(first, firstIndex)}, or move ${describeColumn(column, columnIndex)} ahead of it in the Results order.`,
				location,
				{
					...columnDetails(column, columnIndex),
					shape: "first-column-differs",
					firstUuid: first.uuid,
					firstLabel: caseListColumnLabel(first),
				},
			),
		);
	}

	return errors;
}

/** The field a rule lands on; none for a carrier or for a rule another rule
 *  with its join text replaced. */
function landingField(
	plan: CaseListOrderPlan,
	landsOn: number | "carrier" | undefined,
): CaseListShortField | undefined {
	return typeof landsOn === "number" ? plan.fields[landsOn] : undefined;
}

function columnDetails(
	column: Column,
	columnIndex: number,
): Record<string, string> {
	return {
		slot: `caseListConfig.columns[${columnIndex}].sort`,
		columnIndex: String(columnIndex),
		columnUuid: column.uuid,
	};
}
