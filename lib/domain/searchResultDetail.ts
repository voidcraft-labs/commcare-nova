import { partAnswer } from "./answers";
import type { BlueprintDoc } from "./blueprint";
import { detailTabForColumn } from "./detailTabs";
import { expressionChildren } from "./expression/children";
import {
	fixedColumnTruth,
	fixedSwitchTest,
} from "./expression/fixedColumnValue";
import type { Expression, Term } from "./expression/types";
import { walkExpression, walkExpressionNodes } from "./expression/walk";
import {
	type Column,
	effectiveCaseSearchConfig,
	type Module,
	moduleFormsReadSearch,
	moduleSearchWorkflow,
	projectSearchOf,
	type SearchInputDef,
	searchInputRequestKey,
} from "./modules";
import { declaredPlatforms, type Platform } from "./platforms";
import type { SearchResultDetailText } from "./searchResultDetailShape";
import type { Uuid } from "./uuid";

type CalculatedColumn = Extract<Column, { kind: "calculated" }>;

/** Android opens local cases before a standalone Search, even when Web
 * Apps launches Search automatically. Only an inline Search supplies
 * results to the list itself. Both routes lack submitted answers. */
export function searchResultCalculationNeedsWebApps(
	module: Module,
	result: NonNullable<CalculatedColumn["searchResultCalculation"]>,
): boolean {
	return (
		(result.searchOnly === true && !moduleFormsReadSearch(module)) ||
		searchResultAlwaysReadsAnswer(result.expression)
	);
}

/** Android has the returned records when drawing a Results row. It never
 * loads the submitted prompt instance there. Block a column that must read
 * it. A lazy branch can instead use the returned records, so Preview checks
 * that branch against the actual row and its result frame. */
export const searchResultAlwaysReadsAnswer = partAnswer(
	"Search result always reads a submitted answer",
	alwaysReadsAnswer,
	{ heldWhileDeriving: true },
);

function alwaysReadsAnswer(node: Expression | Term): boolean {
	if (node.kind === "input" || node.kind === "search-field-nodes") return true;
	if (node.kind === "if")
		return choiceAlwaysReadsAnswer([node.cond, node.then, node.else]);
	if (node.kind === "call" && node.fn === "cond")
		return choiceAlwaysReadsAnswer(node.args);
	if (node.kind === "switch") {
		// Each case prints as another if. Once a test must match, neither
		// the later cases nor the fallback can avoid the selected read.
		if (searchResultAlwaysReadsAnswer(node.on)) return true;
		const test = fixedSwitchTest(node.on);
		for (const branch of node.cases) {
			const chosen = test(branch.when);
			if (chosen !== false && !searchResultAlwaysReadsAnswer(branch.then))
				return false;
			if (chosen === true) return true;
		}
		return searchResultAlwaysReadsAnswer(node.fallback);
	}
	if (node.kind === "and" || node.kind === "or") {
		const proceed = node.kind === "and";
		for (const clause of node.clauses) {
			if (searchResultAlwaysReadsAnswer(clause)) return true;
			if (fixedColumnTruth(clause) !== proceed) break;
		}
		return false;
	}
	// These two comparisons also print as short-circuiting and/or chains.
	if (node.kind === "between" && node.lower && node.upper)
		return (
			searchResultAlwaysReadsAnswer(node.left) ||
			searchResultAlwaysReadsAnswer(node.lower) ||
			(fixedColumnTruth({
				kind: node.lowerInclusive ? "gte" : "gt",
				left: node.left,
				right: node.lower,
			}) === true &&
				searchResultAlwaysReadsAnswer(node.upper))
		);
	if (node.kind === "multi-select-contains")
		return (
			searchResultAlwaysReadsAnswer(node.property) ||
			searchResultAlwaysReadsAnswer(node.values[0])
		);
	// A path with no rows never evaluates its predicate or projected leaf.
	if (node.kind === "filtered-nodes" || node.kind === "project")
		return searchResultAlwaysReadsAnswer(node.of);
	// Core evaluates every coalesce argument before choosing its value.
	return expressionChildren(node).some(
		(child) =>
			child.kind !== "relation" &&
			(!("slot" in child.role) || child.role.slot !== "where") &&
			searchResultAlwaysReadsAnswer(child.value),
	);
}

function choiceAlwaysReadsAnswer(args: readonly Expression[]): boolean {
	for (let index = 0; index < args.length - 1; index += 2) {
		const condition = args[index];
		if (searchResultAlwaysReadsAnswer(condition)) return true;
		const chosen = fixedColumnTruth(condition);
		if (chosen !== false && !searchResultAlwaysReadsAnswer(args[index + 1]))
			return false;
		if (chosen === true) return true;
	}
	return (
		args.length > 0 && searchResultAlwaysReadsAnswer(args[args.length - 1])
	);
}

type ResolvedResultText = { readonly localText: string } & (
	| { readonly text: string }
	| {
			readonly inputName: string;
			readonly inputUuid?: Uuid;
			readonly prefix: string;
			readonly suffix: string;
			readonly onList?: true;
			readonly explicitString?: true;
	  }
);

function startsWithSearch(module: Module): boolean {
	const workflow = moduleSearchWorkflow(module);
	return workflow === "searchFirst" || workflow === "skipToResults";
}

function literalText(column: CalculatedColumn): string | undefined {
	const expr = column.expression;
	return expr.kind === "term" &&
		expr.term.kind === "literal" &&
		typeof expr.term.value === "string"
		? expr.term.value
		: undefined;
}

/** All Results expressions over one menu share the submitted names. The
 * name on the request can differ from the name used inside a form. */
export const searchRequestKeys = partAnswer(
	"submitted Search request keys",
	(inputs: readonly SearchInputDef[]) => {
		const names = new Map<Uuid, string>();
		for (const input of inputs)
			if (!names.has(input.uuid))
				names.set(input.uuid, searchInputRequestKey(input));
		return names;
	},
	{ heldWhileDeriving: true },
);

/** An unbound name can have no owner. A name with several owners cannot
 * identify the submitted answer, even in a branch that names a UUID. */
const requestOwners = partAnswer(
	"Search request key owners",
	(inputs: readonly SearchInputDef[]) => {
		const owners = new Map<string, Uuid | null>();
		for (const input of inputs) {
			const name = searchInputRequestKey(input);
			const prior = owners.get(name);
			owners.set(
				name,
				prior === undefined || prior === input.uuid ? input.uuid : null,
			);
		}
		return owners;
	},
	{ heldWhileDeriving: true },
);

/** Read a submitted value only on the Web Apps route that supplied it. */
export function resolveSearchResultDetailText(
	doc: Pick<BlueprintDoc, "appSettings">,
	module: Module,
	column: CalculatedColumn,
	branch: SearchResultDetailText,
): ResolvedResultText | undefined {
	return doc.appSettings.runsOnlyOn === "web-apps"
		? resolveSearchResultDetailRoute(module, column, branch)
		: undefined;
}

/** Check the route and column shape before the reader offers platform choices. */
export function resolveSearchResultDetailRoute(
	module: Module,
	column: CalculatedColumn,
	branch: SearchResultDetailText,
): ResolvedResultText | undefined {
	const config = module.caseListConfig;
	const onList = "onList" in branch && branch.onList === true;
	if (
		config === undefined ||
		!startsWithSearch(module) ||
		moduleFormsReadSearch(module) ||
		projectSearchOf(module) !== undefined ||
		config.selection !== undefined ||
		config.detailTabs !== undefined ||
		config.detailTile !== undefined ||
		(onList
			? column.notOnList === true ||
				column.visibleInList === false ||
				column.visibleInDetail !== false ||
				module.caseListMenuItem !== undefined ||
				config.tile !== undefined
			: column.notOnList !== true || column.visibleInDetail === false) ||
		column.sort !== undefined ||
		column.texts !== undefined ||
		column.showAs !== undefined ||
		column.loadBehavior !== undefined ||
		column.rowField !== undefined
	)
		return;
	const localText = literalText(column);
	if (
		localText === undefined ||
		!canPrint(localText) ||
		(onList && localText !== "")
	)
		return;
	if ("text" in branch) {
		return canPrint(branch.text) ? { text: branch.text, localText } : undefined;
	}
	const explicitString = "explicitString" in branch && branch.explicitString;
	if (explicitString && !onList) return;
	if (!canPrint(branch.prefix) || !canPrint(branch.suffix)) return;
	const inputName =
		"inputUuid" in branch
			? searchRequestKeys(config.searchInputs).get(branch.inputUuid)
			: branch.unboundInputName;
	if (inputName === undefined || !canPrint(inputName)) return;
	const inputUuid = requestOwners(config.searchInputs).get(inputName);
	if (inputUuid === null) return;
	return {
		inputName,
		...(inputUuid !== undefined && { inputUuid }),
		prefix: branch.prefix,
		suffix: branch.suffix,
		localText,
		...(onList && { onList }),
		...(explicitString && { explicitString: true }),
	};
}

function canPrint(text: string): boolean {
	return !(text.includes("'") && text.includes('"'));
}

export function searchResultCalculationCanRun(
	module: Module,
	column: CalculatedColumn,
): boolean {
	const result = column.searchResultCalculation;
	const config = module.caseListConfig;
	const onList = column.visibleInList !== false && column.notOnList !== true;
	const onDetail = column.visibleInDetail !== false;
	if (
		!result ||
		!config ||
		effectiveCaseSearchConfig(module) === undefined ||
		projectSearchOf(module) ||
		column.searchResultDetail ||
		column.sort ||
		column.rowField ||
		(config.detailTile && onDetail) ||
		(config.tile && onList)
	)
		return false;
	return (
		!result.searchOnly ||
		(startsWithSearch(module) &&
			module.caseListMenuItem === undefined &&
			(onDetail || onList))
	);
}

/**
 * A formula over this menu's Search answers alone: it reads an answer
 * (`input`, or this Search's own `search-field-nodes`) and never the
 * results themselves (this Search's own result rows). The ordinary
 * calculation and the search-only result calculation hold such a formula
 * alike, and both print it as one wire on a menu whose forms read its
 * Search: `instance('search-input:results:<name>')` and never
 * `instance('results:<name>')`, the test the reader makes on that wire
 * (`reader/caseList/resultDetailText.ts::readSearchResultFormula`).
 */
export function readsOnlySearchAnswers(expression: Expression): boolean {
	let answers = false;
	let results = false;
	walkExpression(expression, {
		visitExpression: (node) => {
			if (
				node.kind === "cases" &&
				node.source === "search-results" &&
				node.supplier === undefined
			)
				results = true;
		},
		visitTerm: (term) => {
			if (
				term.kind === "input" ||
				(term.kind === "search-field-nodes" && term.supplier === undefined)
			)
				answers = true;
		},
	});
	return answers && !results;
}

/**
 * The one stored shape of a calculated column over the Search's answers, on
 * a menu whose forms read its Search, when the column holds the other one.
 *
 * Such a menu lists only what its Search found, in its own case list and its
 * Details, so a formula over the answers alone (`readsOnlySearchAnswers`)
 * prints one wire as the ordinary calculation and as the search-only result
 * calculation (`suite/case-list/columns.ts::buildCalculatedField`) and means
 * one thing. Which of the two the document holds follows the menu: the
 * search-only one wherever it can run (`searchResultCalculationCanRun`), the
 * ordinary one wherever it cannot (a sort, a tile, a case list menu item),
 * so a later sort, tile or menu item is judged as the ordinary column it
 * accepted all along. A search-only formula that reads the results has no
 * ordinary twin and is never returned. Undefined where the column already
 * holds its shape or is not such a column.
 */
export function canonicalSearchAnswerColumn(
	module: Module,
	column: Column,
): CalculatedColumn | undefined {
	if (
		column.kind !== "calculated" ||
		column.searchResultDetail !== undefined ||
		column.inlineResultProperty === true ||
		column.loadBehavior !== undefined ||
		!moduleFormsReadSearch(module) ||
		detailTabForColumn(module.caseListConfig, column.uuid)?.rowSource !==
			undefined
	)
		return undefined;
	const result = column.searchResultCalculation;
	if (result === undefined) {
		if (!readsOnlySearchAnswers(column.expression)) return undefined;
		const candidate: CalculatedColumn = {
			...column,
			expression: { kind: "term", term: { kind: "literal", value: "" } },
			searchResultCalculation: {
				expression: column.expression,
				searchOnly: true,
			},
		};
		return searchResultCalculationCanRun(module, candidate)
			? candidate
			: undefined;
	}
	if (
		result.searchOnly !== true ||
		!readsOnlySearchAnswers(result.expression) ||
		searchResultCalculationCanRun(module, column)
	)
		return undefined;
	const { searchResultCalculation: _searchOnly, ...ordinary } = column;
	return { ...ordinary, expression: result.expression };
}

/** A sort, tile or menu item can put the very same inline calculation
 * back in the ordinary slot. Android still evaluates it over its Search
 * response, without a submitted-answer instance. */
export function androidResultCalculation(
	module: Module,
	column: CalculatedColumn,
): CalculatedColumn["searchResultCalculation"] {
	if (column.searchResultCalculation)
		return searchResultCalculationCanRun(module, column)
			? column.searchResultCalculation
			: undefined;
	if (
		!moduleFormsReadSearch(module) ||
		column.rowField ||
		!readsOnlySearchAnswers(column.expression)
	)
		return;
	return { expression: column.expression, searchOnly: true };
}

export function showsSearchResultOnDetail(
	column: ResolvedResultText | ResolvedResultCalculation,
): boolean {
	return "onDetail" in column
		? column.onDetail
		: !("onList" in column && column.onList);
}

type ResolvedResultCalculation = {
	readonly inputUuids: readonly Uuid[];
	readonly onList: boolean;
	readonly onDetail: boolean;
};

/** Both platforms can read the returned records. Only Web Apps supplies
 * submitted answers, even when the app also runs on Android. */
export function searchResultDetailColumns(
	doc: Pick<BlueprintDoc, "appSettings">,
	module: Module,
	platform: Platform = "web-apps",
) {
	if (!declaredPlatforms(doc).includes(platform)) return [];
	return (module.caseListConfig?.columns ?? []).flatMap<
		(ResolvedResultText | ResolvedResultCalculation) & {
			columnUuid: Column["uuid"];
		}
	>((column) => {
		if (column.kind !== "calculated") return [];
		const result =
			platform === "android"
				? androidResultCalculation(module, column)
				: searchResultCalculationCanRun(module, column)
					? column.searchResultCalculation
					: undefined;
		if (result) {
			const inputUuids = new Set<Uuid>();
			if (platform === "web-apps")
				walkExpressionNodes(result.expression, (node) => {
					if (node.kind === "term" && node.term.kind === "input")
						inputUuids.add(node.term.searchInputUuid);
				});
			return [
				{
					columnUuid: column.uuid,
					inputUuids: [...inputUuids],
					onList: column.visibleInList !== false && column.notOnList !== true,
					onDetail: column.visibleInDetail !== false,
				},
			];
		}
		if (!column.searchResultDetail || platform === "android") return [];
		const resolved = resolveSearchResultDetailText(
			doc,
			module,
			column,
			column.searchResultDetail,
		);
		return resolved ? [{ columnUuid: column.uuid, ...resolved }] : [];
	});
}
