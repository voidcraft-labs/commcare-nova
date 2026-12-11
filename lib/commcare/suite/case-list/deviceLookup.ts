import type { Element } from "domhandler";
import type { Expression } from "@/lib/domain/expression/types";
import type {
	CaseListDeviceLookup,
	DeviceLookupExtra,
	LookupResultKeyAffixes,
} from "@/lib/domain/modules";
import type { Uuid } from "@/lib/domain/uuid";
import { el, type WireElementContext, xel } from "../../elementBuilders";
import type { RewriteControl } from "../../emissionRewrites";
import type { ModuleExpressionContexts } from "../../expressionContext";
import {
	identityLookupWireNaming,
	type LookupWireNaming,
} from "../../lookup/naming";
import { literalText } from "../../reader/caseList/literalText";
import { lookupResultKey } from "../../reader/caseList/lookupResultKey";
import { sameXPathText } from "../../reader/syntaxCompare";
import { sharedFormSyntax } from "../../reader/syntaxRead";
import { w } from "../../xpath/wire/builders";
import {
	sessionContextPath,
	toWire,
	type WireTermBindings,
} from "../../xpath/wire/fromExpression";
import { serializeWire } from "../../xpath/wire/serialize";
import type { WireExpr } from "../../xpath/wire/tree";

export const lookupEvaluateExtrasControl = {
	key: "force_xpath_parsing",
	value: "yes",
} as const;

/** HQ's account suffix and Android's legacy reporting-domain check. */
export function isLegacyLookupProject(domain: string | undefined): boolean {
	return domain?.toLowerCase() === "icds-cas";
}

/** Values the companion receives before the worker chooses a case. */
function deviceLookupExtraWire(
	extra: Exclude<
		DeviceLookupExtra,
		{ shadowedText: string } | { legacyText: string }
	>,
	expressions: ModuleExpressionContexts,
	target: "hq-json" | "suite",
	naming?: LookupWireNaming,
	datumId?: WireTermBindings["datumId"],
): WireExpr {
	if ("formula" in extra)
		return deviceLookupExtraFormulaWire(
			extra.formula,
			extra.uuid,
			expressions,
			target,
			naming,
			datumId,
		);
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

/** Ordinary arguments are expressions. Evaluation controls are raw protocol
 * values Core compares to the exact token yes. The same list owns both wire carriers. */
export function deviceLookupArgumentRows(
	lookup: CaseListDeviceLookup,
	expressions: ModuleExpressionContexts,
	target: "hq-json" | "suite",
	naming?: LookupWireNaming,
	datumId?: WireTermBindings["datumId"],
) {
	const controls =
		lookup.evaluationControls ??
		(lookup.evaluateExtras
			? [
					{
						before: lookup.extras.length,
						value: lookupEvaluateExtrasControl.value,
					},
				]
			: []);
	const rows: Array<
		| { key: string; expression: WireExpr }
		| {
				key: string;
				protocolText: string;
				expression?: WireExpr;
				parseInOrdinaryMode?: true;
		  }
	> = [];
	let seen = 0;
	for (let position = 0; position <= lookup.extras.length; position++) {
		while (controls[seen]?.before === position) {
			rows.push({
				key: lookupEvaluateExtrasControl.key,
				protocolText: controls[seen++].value,
			});
		}
		const extra = lookup.extras[position];
		if (extra === undefined) continue;
		if ("shadowedText" in extra) {
			rows.push({ key: extra.name, protocolText: extra.shadowedText });
			continue;
		}
		if ("legacyText" in extra) {
			rows.push({
				key: extra.name,
				protocolText: extra.legacyText,
				...(extra.legacyLiteral && { parseInOrdinaryMode: true }),
			});
			continue;
		}
		const expression = deviceLookupExtraWire(
			extra,
			expressions,
			target,
			naming,
			datumId,
		);
		const spelling = extra.savedSpelling;
		const printed =
			spelling === undefined
				? undefined
				: serializeWire(expression, {
						target: "hq-json",
						interpolation: "none",
					}).text;
		const sameFixedValue = () => {
			if (spelling === undefined || !("value" in extra)) return false;
			const syntax = sharedFormSyntax(spelling);
			return syntax.ok && literalText(syntax.node, true) === extra.value;
		};
		rows.push(
			spelling !== undefined &&
				printed !== undefined &&
				(sameXPathText(spelling, printed) || sameFixedValue())
				? { key: extra.name, protocolText: spelling, expression }
				: { key: extra.name, expression },
		);
	}
	return rows;
}

/** A legacy device can use the original text as protocol data. */
export function lookupArgumentElement(
	row: ReturnType<typeof deviceLookupArgumentRows>[number],
	wire: WireElementContext,
): Element {
	const element =
		row.expression === undefined
			? el("extra", { key: row.key })
			: xel(
					"extra",
					{ attributes: { key: row.key }, xpath: { value: row.expression } },
					wire,
				);
	if ("protocolText" in row) element.attribs.value = row.protocolText;
	return element;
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

/** Arguments are resolved once, before the list has supplied a case row. */
export function deviceLookupExtraFormulaWire(
	formula: Expression,
	extraUuid: Uuid,
	expressions: ModuleExpressionContexts,
	target: "hq-json" | "suite",
	naming?: LookupWireNaming,
	datumId?: WireTermBindings["datumId"],
	/** The rewrites a reader's print leaves out or reports; absent, the
	 *  emitter's own print. */
	rewrites?: RewriteControl,
): WireExpr {
	const types = expressions({
		slot: "device_lookup_extra_value",
		member: { extraUuid },
	});
	return toWire(formula, {
		target,
		types,
		rewrites,
		bindings: {
			datumId,
			searchResultInstance: types.companionSearchStorage,
			searchInputNames: new Map(
				types.profile.searchInputs.map((input) => [
					input.uuid,
					input.wireName ?? input.name,
				]),
			),
			searchInputInstanceId:
				types.companionSearchStorage === undefined
					? undefined
					: `search-input:${types.companionSearchStorage}`,
			lookup: {
				naming: naming ?? identityLookupWireNaming(),
				instanceScope: "suite",
			},
		},
	});
}

/** The response column runs with each candidate row as its case context. */
export function deviceLookupResultFormulaWire(
	formula: Expression,
	expressions: ModuleExpressionContexts,
	target: "hq-json" | "suite",
	naming?: LookupWireNaming,
	datumId?: WireTermBindings["datumId"],
	/** The rewrites a reader's print leaves out or reports; absent, the
	 *  emitter's own print. */
	rewrites?: RewriteControl,
): WireExpr {
	const types = expressions({ slot: "device_lookup_result_key" });
	return toWire(formula, {
		target,
		types,
		rewrites,
		bindings: {
			datumId,
			searchResultInstance: types.companionSearchStorage,
			searchInputNames: new Map(
				types.profile.searchInputs.map((input) => [
					input.uuid,
					input.wireName ?? input.name,
				]),
			),
			searchInputInstanceId:
				types.companionSearchStorage === undefined
					? undefined
					: `search-input:${types.companionSearchStorage}`,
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
	datumId?: WireTermBindings["datumId"],
): WireExpr {
	if (lookup.resultFormula === undefined)
		return lookupCaseKeyWire(lookup.resultProperty, lookup.resultKeyAffixes);
	const formula = deviceLookupResultFormulaWire(
		lookup.resultFormula,
		expressions,
		target,
		naming,
		datumId,
	);
	// A formula whose print is a compact key (the case's id, or one text
	// property of the row, between fixed texts) is written in the key's own
	// print, which CommCare reads as the same key: the reader holds the
	// template as that key, and the formula and the key print one template
	// (`reader/caseList/index.ts::lookupResultFormulasAsKeys`).
	const hqFormula =
		target === "hq-json"
			? formula
			: deviceLookupResultFormulaWire(
					lookup.resultFormula,
					expressions,
					"hq-json",
					naming,
					datumId,
				);
	const key = lookupResultKey(
		serializeWire(hqFormula, { target: "hq-json", interpolation: "none" }).text,
	);
	return key === undefined
		? formula
		: lookupCaseKeyWire(key.resultProperty, key.resultKeyAffixes);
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
