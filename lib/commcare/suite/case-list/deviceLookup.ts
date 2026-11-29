import type { Element } from "domhandler";
import type {
	DeviceLookupExtra,
	LookupResultKeyAffixes,
} from "@/lib/domain/modules";
import { el, type WireElementContext, xel } from "../../elementBuilders";
import { w } from "../../xpath/wire/builders";
import { sessionContextPath } from "../../xpath/wire/fromExpression";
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

export function lookupConfidenceColumn(
	moduleIndex: number,
	wire: WireElementContext,
	resultProperty?: string,
	resultKeyAffixes?: LookupResultKeyAffixes,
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
							function: lookupCaseKeyWire(resultProperty, resultKeyAffixes),
						},
					},
					wire,
				),
			]),
		]),
	]);
}
