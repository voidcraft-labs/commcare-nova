import type { Element } from "domhandler";
import type { Expression } from "@/lib/domain/expression/types";
import type {
	CaseListDeviceLookup,
	DeviceLookupExtra,
	LookupResultKeyAffixes,
} from "@/lib/domain/modules";
import { el, type WireElementContext, xel } from "../../elementBuilders";
import type { ModuleExpressionContexts } from "../../expressionContext";
import {
	identityLookupWireNaming,
	type LookupWireNaming,
} from "../../lookup/naming";
import { w } from "../../xpath/wire/builders";
import { sessionContextPath, toWire } from "../../xpath/wire/fromExpression";
import type { WireExpr } from "../../xpath/wire/tree";

export const lookupEvaluateExtrasControl = {
	key: "force_xpath_parsing",
	value: "yes",
} as const;

export function isLookupEvaluateExtrasControl(value: unknown): boolean {
	return (
		typeof value === "object" &&
		value !== null &&
		Object.keys(value).length === 2 &&
		"key" in value &&
		value.key === lookupEvaluateExtrasControl.key &&
		"value" in value &&
		value.value === lookupEvaluateExtrasControl.value
	);
}

/** Android checks this control as the unquoted token `yes`. */
export function lookupEvaluateExtrasWire(): WireExpr {
	return w.context([w.step(lookupEvaluateExtrasControl.value)]);
}

/** Values the companion receives before the worker chooses a case. */
export function deviceLookupExtraWire(extra: DeviceLookupExtra): WireExpr {
	if ("value" in extra) return w.str(extra.value);
	const expression = extra.expression;
	if (expression.kind === "term")
		return sessionContextPath(expression.term.field);
	const addition =
		"compactSum" in extra && extra.compactSum ? w.compactAddition : w.add;
	return addition(
		w.num(expression.left.term.value),
		w.num(expression.right.term.value),
	);
}

export function lookupConfidenceLocaleId(moduleIndex: number): string {
	return `case_lists.m${moduleIndex}.callout.header`;
}

export function lookupCaseKeyWire(
	property?: string,
	affixes?: LookupResultKeyAffixes,
): WireExpr {
	const key = w.context([
		property === undefined ? w.attr("case_id") : w.step(property),
	]);
	return affixes === undefined
		? key
		: w.call("concat", [
				...(affixes.prefix === undefined ? [] : [w.str(affixes.prefix)]),
				key,
				...(affixes.suffix === undefined ? [] : [w.str(affixes.suffix)]),
			]);
}

/** The response column runs with each candidate row as its case context. */
export function deviceLookupResultFormulaWire(
	formula: Expression,
	expressions: ModuleExpressionContexts,
	target: "hq-json" | "suite",
	naming?: LookupWireNaming,
): WireExpr {
	return toWire(formula, {
		target,
		types: expressions({ slot: "device_lookup_result_key" }),
		bindings: {
			lookup: {
				naming: naming ?? identityLookupWireNaming(),
				instanceScope: "suite",
			},
		},
	});
}

export function deviceLookupResultWire(
	lookup: CaseListDeviceLookup,
	expressions: ModuleExpressionContexts,
	target: "hq-json" | "suite",
	naming?: LookupWireNaming,
): WireExpr {
	return lookup.resultFormula === undefined
		? lookupCaseKeyWire(lookup.resultProperty, lookup.resultKeyAffixes)
		: deviceLookupResultFormulaWire(
				lookup.resultFormula,
				expressions,
				target,
				naming,
			);
}

export function lookupConfidenceColumn(
	moduleIndex: number,
	wire: WireElementContext,
	key: WireExpr,
): Element {
	return el("field", {}, [
		el("header", {}, [
			el("text", {}, [
				el("locale", { id: lookupConfidenceLocaleId(moduleIndex) }),
			]),
		]),
		el("template", {}, [
			el("text", {}, [
				xel(
					"xpath",
					{
						xpath: {
							function: key,
						},
					},
					wire,
				),
			]),
		]),
	]);
}
