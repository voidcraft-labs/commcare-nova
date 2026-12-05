import type { Module } from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression";
import {
	moduleFormsReadSearch,
	searchInputRequestKey,
} from "@/lib/domain/modules";
import type { Uuid } from "@/lib/domain/uuid";
import type { RewriteControl } from "../../emissionRewrites";
import type { ModuleExpressionContexts } from "../../expressionContext";
import { w } from "../../xpath/wire/builders";
import { guardRead } from "../../xpath/wire/emptyRows";
import { toWire, type WireTermBindings } from "../../xpath/wire/fromExpression";
import {
	STANDALONE_SEARCH_INPUT_INSTANCE_ID,
	searchInputInstance,
} from "../../xpath/wire/instances";
import type { InstanceRoot } from "../../xpath/wire/rowScope";
import type { WireExpr } from "../../xpath/wire/tree";
import {
	searchInputInstanceId,
	searchStorageInstance,
} from "../case-search/types";

/** Resolved wire name and literal text of the first supported result-only
 * calculation. Domain callers must bind the prompt by its UUID. */
export interface ResultDetailPromptWire {
	readonly inputName: string;
	readonly prefix: string;
	readonly suffix: string;
	readonly localText: string;
	readonly onList?: true;
	readonly explicitString?: true;
}

/** Both native detail projections share one column. The outer branch never
 * touches the Search instance for a case belonging to the ordinary roster.
 * The inner guard counts this exact prompt, even when a different prompt in
 * the same instance was answered. */
export type ResultDetailTextWire =
	| ResultDetailPromptWire
	| { readonly text: string; readonly localText: string };

export function resultDetailTextWire(input: ResultDetailTextWire) {
	if ("onList" in input && input.onList === true) {
		const node = resultPromptNode(input.inputName);
		const value = input.explicitString ? w.call("string", [node]) : node;
		const args = [
			...(input.prefix ? [w.str(input.prefix)] : []),
			value,
			...(input.suffix ? [w.str(input.suffix)] : []),
		];
		return args.length === 1 ? value : w.call("concat", args);
	}
	return guardRead(
		"text" in input ? w.str(input.text) : answeredText(input),
		resultRosterNode("results"),
		w.str(input.localText),
	);
}

/** The parent roster of a case row in the standard short or long detail. */
export function resultRosterNode(name: string) {
	return w.current([w.parent(), w.parent(), w.step(name)]);
}

/** The saved answer name may differ from the Builder’s question name. */
export function resultCalculationInputNames(
	menu: Module,
): ReadonlyMap<Uuid, string> {
	return new Map(
		(menu.caseListConfig?.searchInputs ?? []).map((input) => [
			input.uuid,
			searchInputRequestKey(input),
		]),
	);
}

function calculationSearchShape(menu: Module) {
	return {
		inlineSearch: moduleFormsReadSearch(menu),
		resultsName: menu.searchResultsName,
	};
}

export function resultCalculationExpressionWire(
	expression: Expression,
	options: {
		readonly columnUuid: Uuid;
		readonly menu: Module;
		readonly expressions: ModuleExpressionContexts;
		readonly bindings: WireTermBindings;
		readonly target: "hq-json" | "suite";
		readonly root?: InstanceRoot;
		readonly rewrites?: RewriteControl;
		readonly branch?: "search-result";
	},
): WireExpr {
	return toWire(expression, {
		target: options.target,
		root:
			options.branch === "search-result"
				? searchStorageInstance(calculationSearchShape(options.menu))
				: options.root,
		types: options.expressions({
			slot: "case_list_column_expression",
			member: {
				columnUuid: options.columnUuid,
				...(options.branch !== undefined && { branch: options.branch }),
			},
		}),
		bindings:
			options.branch === "search-result"
				? {
						...options.bindings,
						searchResultInstance: searchStorageInstance(
							calculationSearchShape(options.menu),
						),
						searchInputNames: resultCalculationInputNames(options.menu),
						searchInputInstanceId: searchInputInstanceId(
							calculationSearchShape(options.menu),
						),
					}
				: options.bindings,
		rewrites: options.rewrites,
	});
}

export function resultCalculationChoice(
	result: WireExpr,
	local: WireExpr,
	roster = "results",
): WireExpr {
	return guardRead(result, resultRosterNode(roster), local);
}

function answeredText(input: ResultDetailPromptWire) {
	const node = resultPromptNode(input.inputName);
	return w.call("concat", [
		w.str(input.prefix),
		guardRead(w.call("string", [node]), node, w.str("")),
		w.str(input.suffix),
	]);
}

function resultPromptNode(inputName: string) {
	return w.instance(searchInputInstance(STANDALONE_SEARCH_INPUT_INSTANCE_ID), [
		w.step("input"),
		w.step("field", [w.eq(w.context([w.attr("name")]), w.str(inputName))]),
	]);
}
