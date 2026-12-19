import { current, isDraft } from "immer";
import { partAnswer, partAnswerBy } from "./answers";
import type { BlueprintDoc } from "./blueprint";
import { detailTabForColumn } from "./detailTabs";
import { literal, switchCase, term } from "./expression/builders";
import { expressionChildren } from "./expression/children";
import {
	columnCanVary,
	columnValuesWithoutAnswers,
	comparedColumnGuard,
	fixedColumnTruth,
	fixedSwitchTest,
	keepsDisplayedResult,
	leadingResultAttributeTests,
} from "./expression/fixedColumnValue";
import { type Expression, isExpression, type Term } from "./expression/types";
import { walkExpressionNodes } from "./expression/walk";
import {
	type Column,
	effectiveCaseSearchConfig,
	type Module,
	moduleFormsReadSearch,
	moduleSearchWorkflow,
	moduleShowsFormsInMenuAbove,
	projectSearchOf,
	type SearchInputDef,
	searchInputRequestKey,
} from "./modules";
import { declaredPlatforms, type Platform } from "./platforms";
import { produce } from "./produce";
import type { SearchResultDetailText } from "./searchResultDetailShape";
import { detachedCopyOf } from "./settled";
import type { Uuid } from "./uuid";

type CalculatedColumn = Extract<Column, { kind: "calculated" }>;

/** On Android, a separate Search can leave the local list open first.
 * Core counts the local database root in the guard around the Results
 * formula, so a saved alternative cannot protect a read of that Search.
 * An inline Search supplies its results but no submitted answers. */
export function searchResultCalculationNeedsWebApps(
	module: Module | SearchResultPlacement,
	result: NonNullable<CalculatedColumn["searchResultCalculation"]>,
): boolean {
	const inline =
		"inlineSearch" in module
			? module.inlineSearch
			: moduleFormsReadSearch(module);
	return (
		(!inline &&
			(result.searchOnly === true || readsSearchInstance(result.expression))) ||
		searchResultNeedsWebApps(result.expression)
	);
}

/** A definite answer read on every path. A guard that cannot be
 * evaluated here keeps both alternatives open. */
export function searchResultAlwaysReadsAnswer(node: Expression): boolean {
	return answerRequired(node, "always", "consume");
}

/** Android has the returned rows but no submitted prompt instance.
 * A worker or case can select a branch that needs no answer. An
 * unresolved calculation on literals alone gives no such evidence. */
export function searchResultNeedsWebApps(node: Expression): boolean {
	return answerRequired(node, "platform", "consume");
}

type AnswerCheck = "always" | "platform";
// A caller can need a particular truth value to avoid an answer. Keep
// each of these four checks once per node, including in nested guards.
type AnswerUse = "consume" | "defer" | "true" | "false";
const answerRequired = partAnswerBy(
	"Search result requires a submitted answer",
	(check: AnswerCheck, use: AnswerUse) => [check, use],
	checkAnswer,
	{ heldWhileDeriving: true },
);
// Only discard outcomes proven to read an answer. The stricter platform
// check must not turn an unresolved constant into a known value.
const withoutAnswers = columnValuesWithoutAnswers((node, use) =>
	answerRequired(node, "always", use),
);

function checkAnswer(
	node: Expression | Term,
	check: AnswerCheck,
	use: AnswerUse,
): boolean {
	// XPathPathExpr resolves the instance even when nobody consumes the
	// returned XPathLazyNodeset. Its filters run only on expansion.
	if (node.kind === "input" || node.kind === "search-field-nodes") return true;
	const needs = (child: Expression | Term, childUse: AnswerUse = "consume") =>
		answerRequired(child, check, childUse);
	const mayChoose = (test: Expression) =>
		check === "always" || columnCanVary(test);
	// Work back from the alternatives. When only one runs without an
	// answer, the test must reach that particular outcome without one too.
	function through(
		test: Expression,
		blockedIfTrue: boolean,
		blockedIfFalse: boolean,
	) {
		if (blockedIfTrue && blockedIfFalse) return true;
		return needs(
			test,
			blockedIfTrue ? "false" : blockedIfFalse ? "true" : "consume",
		);
	}
	if (node.kind === "if" || (node.kind === "call" && node.fn === "cond")) {
		const args =
			node.kind === "if" ? [node.cond, node.then, node.else] : node.args;
		let blocked = args.length > 0 && needs(args[args.length - 1], use);
		for (let i = args.length - 3; i >= 0; i -= 2)
			blocked = through(args[i], needs(args[i + 1], use), blocked);
		return blocked;
	}
	if (node.kind === "switch") {
		// Each case prints as another if. Once a test must match, neither
		// the later cases nor the fallback can avoid the selected read.
		if (needs(node.on)) return true;
		const test = withoutAnswers.switchTest(node.on);
		for (const branch of node.cases) {
			const chosen = test(branch.when);
			if (chosen === false) continue;
			const requires = needs(branch.then, use);
			if (chosen === true) return requires;
			if (mayChoose(node.on)) {
				if (!requires) return false;
			} else if (requires) return true;
		}
		return needs(node.fallback, use);
	}
	if (node.kind === "and" || node.kind === "or") {
		const all = node.kind === "and";
		// Reaching the end means true for AND, false for OR. An early
		// exit produces the opposite value and skips every later clause.
		let blocked = all ? use === "false" : use === "true";
		for (let i = node.clauses.length - 1; i >= 0; i--)
			blocked = all
				? through(node.clauses[i], blocked, use === "true")
				: through(node.clauses[i], use === "false", blocked);
		return blocked;
	}
	if (node.kind === "between" && node.lower && node.upper) {
		if (use === "true" && withoutAnswers.missesRange(node)) return true;
		const lower: Expression = {
			kind: node.lowerInclusive ? "gte" : "gt",
			left: node.left,
			right: node.lower,
		};
		const upper: Expression = {
			kind: node.upperInclusive ? "lte" : "lt",
			left: node.left,
			right: node.upper,
		};
		return through(lower, needs(upper, use), use === "true");
	}
	if (node.kind === "multi-select-contains") {
		if (needs(node.property)) return true;
		const stop = withoutAnswers.selectionStops(node);
		const mustFinish = use === (node.quantifier === "all" ? "true" : "false");
		for (const value of node.values) {
			if (needs(value)) return true;
			const ends = stop(value);
			if (ends === true) return mustFinish;
			if (ends === false) continue;
			const varies =
				check === "always" ||
				columnCanVary(node.property) ||
				columnCanVary(value);
			if (mustFinish && !varies) return true;
			if (!mustFinish && varies) return false;
		}
		return use === (node.quantifier === "all" ? "false" : "true");
	}
	if ((use === "true" || use === "false") && isExpression(node)) {
		if (node.kind === "not")
			return needs(node.clause, use === "true" ? "false" : "true");
		if (node.kind === "call" && node.fn === "boolean" && node.args.length === 1)
			return needs(node.args[0], use);
		if (node.kind === "count" && node.via.kind === "self" && node.where)
			return needs(node.where, use);
		const compared = comparedColumnGuard(node, withoutAnswers.read);
		if (compared) {
			const wanted = use === "true";
			return (
				needs(compared.other) ||
				through(compared.guard, compared.yes !== wanted, compared.no !== wanted)
			);
		}
		const chosen = withoutAnswers.truth(node);
		if (chosen === undefined ? !mayChoose(node) : chosen !== (use === "true"))
			return true;
	}
	if (node.kind === "coalesce") {
		// Core evaluates every argument. It unpacks candidates only until
		// one wins and returns the last one as-is to the calling expression.
		let selecting = true;
		for (const [index, value] of node.values.entries()) {
			const last = index === node.values.length - 1;
			const unpack = selecting && (!last || use !== "defer");
			if (needs(value, unpack ? "consume" : "defer")) return true;
			if (selecting && !last)
				selecting = withoutAnswers.blank(value) ?? !mayChoose(value);
		}
		return false;
	}
	// Counting the current case prints as if(condition, 1, 0). There is
	// no path that can run out of rows before checking that condition.
	if (node.kind === "count" && node.via.kind === "self")
		return node.where !== undefined && needs(node.where);
	if (node.kind === "cases") {
		// The displayed result itself passes this Search's related-row
		// exclusion. Its first filter therefore runs, and each later one
		// runs on the survivors. A position, if any, comes last. Neither
		// the local database nor another Search has that guarantee.
		if (
			use === "defer" ||
			node.source !== "search-results" ||
			node.supplier !== undefined
		)
			return false;
		const firstRowTest = leadingResultAttributeTests(node);
		let blocked = false;
		for (let i = node.where.length - 1; i >= 0; i--) {
			const test = node.where[i];
			if (i >= firstRowTest) blocked = through(test, blocked, false);
			else if (!keepsDisplayedResult(test)) blocked = needs(test);
		}
		return blocked;
	}
	// Other row sets can be empty before a filter or projected leaf runs.
	// Still follow the source, including a query over this Search's rows.
	if (node.kind === "filtered-nodes" || node.kind === "project")
		return needs(node.of, use);
	// XPathSubstrFunc returns immediately for empty text. The offset
	// expressions run, but it need not expand their paths to read numbers.
	if (node.kind === "call" && node.fn === "substr" && node.args.length >= 2) {
		const source = node.args[0];
		if (needs(source)) return true;
		const offsets = withoutAnswers.hasText(source) ?? !mayChoose(source);
		return node.args.some(
			(arg, index) => index > 0 && needs(arg, offsets ? "consume" : "defer"),
		);
	}
	return expressionChildren(node).some(
		(child) =>
			child.kind !== "relation" &&
			(!("slot" in child.role) || child.role.slot !== "where") &&
			needs(child.value),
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

/** A separate Search opens from the list's action. Hiding that action
 * can leave the list open without a query, even with automatic launch. */
function suppliesSearch(module: Module): boolean {
	if (!startsWithSearch(module)) return false;
	const condition =
		effectiveCaseSearchConfig(module)?.searchButtonDisplayCondition;
	return (
		moduleFormsReadSearch(module) ||
		(!moduleShowsFormsInMenuAbove(module) &&
			(!condition || fixedColumnTruth(condition) === true))
	);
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
		(!("text" in branch) && !suppliesSearch(module)) ||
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
		// A submitted prompt has one value across all returned rows.
		// Preserve its sort on the list, including any later tie-breaks.
		(!onList && column.sort !== undefined) ||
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

/** A display switch preserves the column's identity and screen positions.
 * Project the menu once for all proposed formulas and retained displays. */
export interface SearchResultPlacement {
	readonly inlineSearch: boolean;
	readonly hasRowSource: boolean;
	readonly resultRoute:
		| "unavailable"
		| "local-first"
		| "may-skip-search"
		| "requires-alternative"
		| "automatic";
}

export function searchResultPlacement(
	module: Module | undefined,
	column: Column,
): SearchResultPlacement {
	const config = module?.caseListConfig;
	const hasRowSource =
		detailTabForColumn(config, column.uuid)?.rowSource !== undefined;
	const facts = {
		inlineSearch: !!module && moduleFormsReadSearch(module),
		hasRowSource,
	};
	const onList = column.visibleInList !== false && column.notOnList !== true;
	const onDetail = column.visibleInDetail !== false;
	if (
		!module ||
		!config ||
		effectiveCaseSearchConfig(module) === undefined ||
		projectSearchOf(module) ||
		(onDetail && hasRowSource) ||
		(config.detailTile && onDetail) ||
		(config.tile && onList)
	)
		return { ...facts, resultRoute: "unavailable" };
	if (!startsWithSearch(module))
		return { ...facts, resultRoute: "local-first" };
	if (!suppliesSearch(module))
		return { ...facts, resultRoute: "may-skip-search" };
	return {
		...facts,
		resultRoute:
			module.caseListMenuItem === undefined && (onDetail || onList)
				? "automatic"
				: "requires-alternative",
	};
}

export function searchResultCalculationCanRun(
	module: Module | SearchResultPlacement,
	column: CalculatedColumn,
): boolean {
	const result = column.searchResultCalculation;
	if (!result || column.searchResultDetail || column.rowField) return false;
	const { resultRoute, inlineSearch } =
		"resultRoute" in module ? module : searchResultPlacement(module, column);
	if (resultRoute === "unavailable") return false;
	if (result.searchOnly) {
		// A sorted inline answer has an ordinary twin. Preserve that
		// canonical shape and its guard. A calculation over the returned
		// rows has no such twin and sorts by the actual Results value.
		if (
			column.sort &&
			inlineSearch &&
			readsOnlySearchAnswers(result.expression)
		)
			return false;
		return (
			resultRoute === "automatic" ||
			(resultRoute === "may-skip-search" &&
				!readsSearchInstance(result.expression))
		);
	}
	// HQ checks the saved paths before evaluating any guard. With automatic
	// launch it accepts them even if a hidden action leaves the list local.
	if (resultRoute === "may-skip-search")
		return !readsSearchInstance(result.expression);
	if (resultRoute !== "local-first") return true;
	const sources = calculationSources(result.expression);
	return !sources.answers && !sources.results;
}

/** Core resolves a relation from the current instance. The top-level row
 * is a result. An explicit query over device cases changes that root for
 * its predicates and projection, while a submitted answer still requires
 * the request. A row's own name or ID needs neither instance. */
const calculationSources = partAnswer(
	"Instances read by a Results calculation",
	(expression: Expression) => {
		let answers = false;
		let results = false;
		let conditional = false;
		function visit(node: Expression | Term, onResults: boolean) {
			if (
				node.kind === "if" ||
				node.kind === "switch" ||
				node.kind === "and" ||
				node.kind === "or" ||
				node.kind === "between" ||
				(node.kind === "call" && node.fn === "cond")
			)
				conditional = true;
			if (
				node.kind === "input" ||
				(node.kind === "search-field-nodes" && node.supplier === undefined)
			)
				answers = true;
			if (node.kind === "cases") {
				onResults =
					node.source === "search-results" && node.supplier === undefined;
				if (onResults) results = true;
			}
			for (const child of expressionChildren(node)) {
				if (answers && results) return;
				if (child.kind === "relation") {
					if (onResults && child.value.kind !== "self") results = true;
				} else if (
					node.kind === "project" &&
					node.of.kind === "cases" &&
					child.value === node.value
				) {
					visit(
						child.value,
						node.of.source === "search-results" &&
							node.of.supplier === undefined,
					);
				} else visit(child.value, onResults);
			}
		}
		visit(expression, true);
		return { answers, results, conditional };
	},
	{ heldWhileDeriving: true },
);

// Read each test before descending into it. The fixed-value cache can
// share nested conditions on the original tree, never on a mutable draft.
function testValue(value: Expression): Expression {
	return isDraft(value) ? current(value) : value;
}

/** A local case query cannot even compile a Search path in a dead arm.
 * Remove just the branches Core skips, retaining the actual tests (which
 * may themselves read answers), eager fallbacks and every dynamic arm.
 * Keep the saved expression for binding, editing and export. */
function skipUnreachedBranches(node: Expression | Term) {
	const blank = () => term(literal(""));
	if (node.kind === "if") {
		const chosen = fixedColumnTruth(testValue(node.cond));
		if (chosen !== undefined) node[chosen ? "else" : "then"] = blank();
	} else if (node.kind === "call" && node.fn === "cond") {
		for (let i = 0; i < node.args.length - 1; i += 2) {
			const chosen = fixedColumnTruth(testValue(node.args[i]));
			if (chosen === false) node.args[i + 1] = blank();
			if (chosen === true) {
				node.args.length = i + 2;
				node.args.push(blank());
				break;
			}
		}
	} else if (node.kind === "switch") {
		const test = fixedSwitchTest(testValue(node.on));
		for (const [i, branch] of node.cases.entries()) {
			const chosen = test(branch.when);
			if (chosen === false) node.cases[i] = switchCase(branch.when, blank());
			if (chosen === true) {
				node.cases.splice(i + 1);
				node.fallback = blank();
				break;
			}
		}
	} else if (node.kind === "and" || node.kind === "or") {
		const end = node.clauses.findIndex(
			(clause) => fixedColumnTruth(testValue(clause)) === (node.kind === "or"),
		);
		if (end >= 0 && end < node.clauses.length - 1)
			node.clauses.splice(end + 1, node.clauses.length, {
				kind: node.kind === "or" ? "match-none" : "match-all",
			});
	} else if (
		node.kind === "between" &&
		node.lower &&
		node.upper &&
		fixedColumnTruth({
			kind: node.lowerInclusive ? "gte" : "gt",
			left: testValue(node.left),
			right: testValue(node.lower),
		}) === false
	) {
		delete node.upper;
	}
	for (const child of expressionChildren(node))
		if (child.kind !== "relation") skipUnreachedBranches(child.value);
}

export const calculationForLocalCase = partAnswer(
	"Results calculation available without a Search",
	(expression: Expression): Expression | undefined => {
		const { answers, results, conditional } = calculationSources(expression);
		if (!answers && !results) return detachedCopyOf(expression);
		if (!conditional) return;
		const active = produce(detachedCopyOf(expression), skipUnreachedBranches);
		const used = calculationSources(active);
		return used.answers || used.results ? undefined : active;
	},
	{ heldWhileDeriving: true },
);

export function readsSearchInstance(expression: Expression): boolean {
	const { answers, results, conditional } = calculationSources(expression);
	return (
		(answers || results) &&
		(!conditional || calculationForLocalCase(expression) === undefined)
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
	const { answers, results } = calculationSources(expression);
	return answers && !results;
}

/**
 * The one stored shape of a calculated column over the Search's answers, on
 * a menu whose forms read its Search, when the column holds the other one.
 *
 * Such a menu lists only what its Search found, in its own case list and its
 * Details, so a formula over the answers alone (`readsOnlySearchAnswers`)
 * reads the same answers in the ordinary and search-only slots. The
 * ordinary slot guards a read even inside an explicit string conversion
 * (`suite/case-list/columns.ts::buildCalculatedField`). Which of the two
 * the document holds follows the menu: the
 * search-only one wherever it can run (`searchResultCalculationCanRun`), the
 * ordinary one wherever it cannot (a sort, a tile, a case list menu item),
 * so a later sort, tile or menu item is judged as the ordinary column it
 * accepted all along. A search-only formula that reads the results has no
 * ordinary twin and is never returned. Undefined where the column already
 * holds its shape or is not such a column.
 */
export function canonicalSearchAnswerColumn(
	module: Module | SearchResultPlacement,
	column: Column,
): CalculatedColumn | undefined {
	if (
		column.kind !== "calculated" ||
		column.searchResultDetail !== undefined ||
		column.inlineResultProperty === true ||
		column.loadBehavior !== undefined ||
		("resultRoute" in module
			? !module.inlineSearch || module.hasRowSource
			: !moduleFormsReadSearch(module) ||
				detailTabForColumn(module.caseListConfig, column.uuid)?.rowSource !==
					undefined)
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
