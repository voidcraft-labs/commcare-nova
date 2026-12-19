import type { SearchInputDecl } from "@/lib/domain/expression/context";
/** Numeric constraints imposed by CCHQ's server-side case-search parser. */

import type { Uuid } from "@/lib/domain";
import {
	searchIndexedNumericValue,
	searchServerDoubleText,
} from "@/lib/domain/expression/searchIndexedComparison";
import type { Expression, SearchInputRef } from "@/lib/domain/expression/types";
import { w } from "../xpath/wire/builders";
import type { SearchInputInstanceId } from "../xpath/wire/fromExpression";
import {
	STANDALONE_SEARCH_INPUT_INSTANCE_ID,
	searchInputInstance,
} from "../xpath/wire/instances";
import type { WireExpr } from "../xpath/wire/tree";

export type RuntimeCsqlNumericConstraint =
	| "whole-number"
	| "nonnegative-whole-number";

export type CsqlNumericValueClassification =
	| { readonly kind: "static-valid"; readonly value: number }
	| {
			readonly kind: "runtime-input";
			readonly inputName: string;
			readonly earlierSearch?: true;
			readonly inputUuid: Uuid;
			readonly inputXPath: WireExpr;
	  }
	| { readonly kind: "unsupported" };

type CsqlCalendarQuantity =
	| CsqlNumericValueClassification
	| { readonly kind: "server-number" };

/** CCHQ calendar shifts accept integral quantities only. */
export function classifyCalendarDateAddQuantity(
	expression: Expression,
	knownInputs: readonly SearchInputDecl[] = [],
	searchInputInstanceId?: SearchInputInstanceId,
	suppliers?: ReadonlyMap<Uuid, string>,
): CsqlCalendarQuantity {
	const known = staticallyKnownDateAddQuantity(expression);
	if (known !== undefined && Number.isInteger(known)) {
		return { kind: "static-valid", value: known };
	}
	const input = numericInput(expression, false);
	const inputUuid = input?.searchInputUuid;
	const inputName = knownInputs.find((input) => input.uuid === inputUuid)?.name;
	if (input && inputUuid !== undefined && inputName !== undefined) {
		return {
			kind: "runtime-input",
			inputUuid,
			inputName,
			...(input.supplier !== undefined && { earlierSearch: true }),
			inputXPath: searchInputXPath(
				input,
				inputName,
				searchInputInstanceId,
				suppliers,
			),
		};
	}
	return isServerCalculatedDateAddQuantity(expression)
		? { kind: "server-number" }
		: { kind: "unsupported" };
}

/** Structural admission used before a runtime-name projection is needed. */
export function isRepresentableCalendarDateAddQuantity(
	expression: Expression,
): boolean {
	const known = staticallyKnownDateAddQuantity(expression);
	return (
		(known !== undefined && Number.isInteger(known)) ||
		numericInput(expression, true) !== undefined ||
		isServerCalculatedDateAddQuantity(expression)
	);
}

/** CCHQ's subcase-count parser calls `int(...)`; Nova forbids truncation. */
export function classifySubcaseCountBound(
	expression: Expression,
	knownInputs: readonly SearchInputDecl[] = [],
	searchInputInstanceId?: SearchInputInstanceId,
	suppliers?: ReadonlyMap<Uuid, string>,
): CsqlNumericValueClassification {
	const known = staticallyKnownNumber(expression);
	if (known !== undefined && Number.isInteger(known) && known >= 0) {
		return { kind: "static-valid", value: known };
	}
	const input = numericInput(expression, true);
	const inputUuid = input?.searchInputUuid;
	const inputName = knownInputs.find((input) => input.uuid === inputUuid)?.name;
	if (input && inputUuid !== undefined && inputName !== undefined) {
		return {
			kind: "runtime-input",
			inputUuid,
			inputName,
			...(input.supplier !== undefined && { earlierSearch: true }),
			inputXPath: searchInputXPath(
				input,
				inputName,
				searchInputInstanceId,
				suppliers,
			),
		};
	}
	return { kind: "unsupported" };
}

/** Structural admission used before a runtime-name projection is needed. */
export function isRepresentableSubcaseCountBound(
	expression: Expression,
): boolean {
	const known = staticallyKnownNumber(expression);
	return (
		(known !== undefined && Number.isInteger(known) && known >= 0) ||
		numericInput(expression, true) !== undefined
	);
}

export function invalidWholeNumberXPath(xpath: WireExpr): WireExpr {
	const number = w.call("number", [xpath]);
	return w.not(w.eq(number, w.call("floor", [number])));
}

export function invalidNonnegativeWholeNumberXPath(xpath: WireExpr): WireExpr {
	const number = w.call("number", [xpath]);
	return w.not(
		w.and(w.eq(number, w.call("floor", [number])), w.gte(number, w.num(0))),
	);
}

function numericInput(
	expression: Expression,
	allowDirectInput: boolean,
): SearchInputRef | undefined {
	if (
		expression.kind === "double" &&
		expression.value.kind === "term" &&
		expression.value.term.kind === "input"
	) {
		return expression.value.term;
	}
	if (
		allowDirectInput &&
		expression.kind === "term" &&
		expression.term.kind === "input"
	) {
		return expression.term;
	}
	return undefined;
}

function staticallyKnownNumber(expression: Expression): number | undefined {
	if (expression.kind === "term" && expression.term.kind === "literal") {
		return finiteNumber(expression.term.value);
	}
	if (expression.kind === "double") {
		return staticallyKnownNumber(expression.value);
	}
	return undefined;
}

function staticallyKnownDateAddQuantity(
	expression: Expression,
): number | undefined {
	const value = expression.kind === "double" ? expression.value : expression;
	if (value.kind === "double") return staticallyKnownDateAddQuantity(value);
	const literalNode =
		value.kind === "value-list" &&
		value.nativeJson === "scalar" &&
		!value.jsonParts
			? value.items[0]
			: value;
	if (literalNode?.kind !== "term" || literalNode.term.kind !== "literal")
		return undefined;
	const literal = literalNode.term.value;
	if (value.kind === "value-list" && typeof literal === "boolean")
		return Number(literal);
	if (
		typeof literal !== "string" ||
		literalNode.term.serverNumber ||
		literalNode.term.searchJsonNumber
	)
		return finiteNumber(literal);
	if (literalNode.term.searchJsonData) return undefined;
	return expression.kind === "double"
		? searchServerDoubleText(literal)
		: searchIndexedNumericValue(literal);
}

/** Keep a computed quantity for HQ to convert. The expression checker
 * still requires an admissible scalar and the runtime checks integrality
 * after evaluation. A fixed malformed or fractional value can fail early. */
function isServerCalculatedDateAddQuantity(expression: Expression): boolean {
	if (expression.kind === "if")
		return [expression.then, expression.else].every(
			isRepresentableCalendarDateAddQuantity,
		);
	if (expression.kind === "switch")
		return [
			...expression.cases.map((branch) => branch.then),
			expression.fallback,
		].every(isRepresentableCalendarDateAddQuantity);
	let source: Expression = expression;
	while (source.kind === "double") source = source.value;
	if (
		source.kind === "value-list" &&
		!source.jsonParts &&
		source.nativeJson === "scalar"
	)
		return source.items.some(
			(item) => item.kind !== "term" || item.term.kind !== "literal",
		);
	return source.kind !== "term" || source.term.kind !== "literal";
}

function finiteNumber(value: unknown): number | undefined {
	if (typeof value === "number")
		return Number.isFinite(value) ? value : undefined;
	if (typeof value !== "string" || value.trim() === "") return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Answer read by a CSQL value or its numeric guard. An earlier menu can
 * have a field with exactly the name used by the current Search. */
export function searchInputXPath(
	input: SearchInputRef,
	name: string,
	searchInputInstanceId: SearchInputInstanceId | undefined,
	suppliers: ReadonlyMap<Uuid, string> | undefined,
): WireExpr {
	const supplier =
		input.supplier === undefined ? undefined : suppliers?.get(input.supplier);
	if (input.supplier !== undefined && supplier === undefined)
		throw new Error(
			"A Search filter needs answers from a menu outside this entry.",
		);
	return w.instance(
		searchInputInstance(
			input.legacySearchInstance
				? "search-input"
				: supplier !== undefined
					? `search-input:results:${supplier}`
					: (searchInputInstanceId ?? STANDALONE_SEARCH_INPUT_INSTANCE_ID),
		),
		[
			w.step("input"),
			w.step("field", [w.eq(w.context([w.attr("name")]), w.str(name))]),
		],
	);
}
