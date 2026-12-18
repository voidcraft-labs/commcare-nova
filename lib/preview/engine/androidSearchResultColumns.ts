import type {
	CaseStore,
	ProjectSearchSort,
	SearchSortCell,
	SearchSortColumn,
} from "@/lib/case-store/store";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import {
	bindCaseTextVariables,
	caseTextKeyVariants,
} from "@/lib/commcare/suite/case-list/calculationText";
import { detailBindings } from "@/lib/commcare/suite/case-list/detailBindings";
import { columnLoadBehavior } from "@/lib/commcare/suite/case-list/optimizations";
import {
	resultCalculationChoice,
	resultCalculationExpressionWire,
} from "@/lib/commcare/suite/case-list/resultDetailText";
import { searchStorageInstance } from "@/lib/commcare/suite/case-search/types";
import {
	serializeWire,
	wireChildren,
} from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	type BlueprintDoc,
	type Column,
	type Module,
	moduleFormsReadSearch,
} from "@/lib/domain";
import { shortColumnDisplay } from "@/lib/domain/caseListOrder";
import type { Expression } from "@/lib/domain/expression";
import { columnRunsOnResults } from "@/lib/domain/expression/detailRowScope";
import { searchResultCalculationCanRun } from "@/lib/domain/searchResultDetail";
import { xpathToString } from "../xpath/coerce";
import { evaluateInDeviceZone } from "../xpath/coreDays";
import {
	evaluate,
	evaluateResultTextParts,
	type XPathTextPart,
} from "../xpath/evaluator";
import { invokeGeneratedJavaRosaFunction } from "../xpath/generatedJavaRosaFunctions";
import {
	XPathInvalidPathError,
	type XPathRuntimeValue,
} from "../xpath/runtimeValues";
import { dayNumberEpochOf, type EvalContext } from "../xpath/types";
import {
	caseCalculation,
	loadExpressionLookupData,
} from "./caseDataBindingHelpers";
import type { CaseRowWithCalculated } from "./caseDataBindingTypes";
import { overlayCaseDatabasePatch } from "./caseDatabasePatch";
import type { CaseListOrderLocale } from "./caseListOrder";
import { expressionReadsPlaces } from "./expressionCaseReads";
import {
	type PreviewSearchSessionValues,
	previewSessionValues,
} from "./identity";
import type { PreviewLookupData } from "./lookupEvaluation";
import type { AuthorizedPreviewContext } from "./previewAuthorization";
import { searchResultsSnapshotFromInstance } from "./searchResultsSnapshot";
import { workerLocationFixture } from "./workerLocationFixture";
import {
	type CaseDatabaseSnapshot,
	type SearchResultsSnapshot,
	secondaryXPathInstances,
} from "./xpathInstances";

type Calculated = Extract<Column, { kind: "calculated" }>;
type ResultColumns = {
	doc: BlueprintDoc;
	menu: Module;
	columns: readonly Calculated[];
	templateNaming?: LookupWireNaming;
	locale?: CaseListOrderLocale;
	timeZone?: string;
};
type Projection = ResultColumns & {
	rows: readonly CaseRowWithCalculated[];
	results: SearchResultsSnapshot;
};
type ListProjection = ResultColumns & {
	sorted: ReadonlySet<string>;
	indexed?: true;
};
type ResultWorld = {
	session: PreviewSearchSessionValues;
	caseDatabase: CaseDatabaseSnapshot;
	lookup?: PreviewLookupData;
};
type LoadResultWorld = {
	loadWorld: (
		expressions: readonly Expression[],
	) => ResultWorld | Promise<ResultWorld>;
};
type Authorized = {
	appId: string;
	store: Pick<CaseStore, "readDeviceCaseDatabase">;
	context: Extract<AuthorizedPreviewContext, { kind: "ready" }>;
	deviceCasePatch?: CaseDatabaseSnapshot;
};

export function androidSearchResultColumns(
	menu: Module,
	screen: "list" | "detail",
): Calculated[] {
	return (menu.caseListConfig?.columns ?? []).filter(
		(column): column is Calculated =>
			column.kind === "calculated" &&
			searchResultCalculationCanRun(menu, column) &&
			(screen === "list"
				? columnRunsOnResults(menu, column)
				: column.visibleInDetail !== false),
	);
}

export function projectAuthorizedAndroidSearchResultColumns(
	args: Projection & Authorized,
) {
	return projectAndroidSearchResultColumns({
		...args,
		...authorizedWorld(args),
	});
}

export function prepareAuthorizedAndroidSearchResultPage(
	args: ListProjection & Authorized,
) {
	return prepareAndroidSearchResultPage({
		...args,
		...authorizedWorld(args),
	});
}

function authorizedWorld(args: ResultColumns & Authorized): LoadResultWorld {
	const { appId, doc, store, context, deviceCasePatch } = args;
	return {
		async loadWorld(expressions) {
			const lookup = await loadExpressionLookupData(context.scope, expressions);
			const read = await store.readDeviceCaseDatabase({
				appId,
				restoreScope: context.restoreScope,
			});
			const locations = expressions.some(expressionReadsPlaces)
				? await workerLocationFixture(appId, doc, context.identity.personaUuid)
				: undefined;
			return {
				lookup,
				session: previewSessionValues(context.identity, context.device),
				caseDatabase: {
					...(deviceCasePatch
						? overlayCaseDatabasePatch(read, deviceCasePatch)
						: read),
					workerGroups: context.restoreScope.groups,
					locations,
				},
			};
		},
	};
}

/** EntityLoaderHelper loads every eligible reference before sorting.
 * NodeEntityFactory evaluates every field, including a non-sort field on
 * a later page. Only an optimized detail uses AsyncEntity instead. Load
 * the worker's world before the transaction, then bind the fields once to
 * the response the store captured. */
export async function prepareAndroidSearchResultPage(
	args: ListProjection & LoadResultWorld,
) {
	const config = args.menu.caseListConfig;
	const optimized = config?.columns.some(
		(column) =>
			shortColumnDisplay(config, column) === "visible" &&
			columnLoadBehavior(config, column) !== undefined,
	);
	const failures = optimized ? new Map<string, string[]>() : undefined;
	const bind = await prepareResultFields(args, failures);
	const display = new Map<string, ResultField>();
	let eligible: readonly string[] | undefined;
	const projectSort: ProjectSearchSort = (instance, ids) => {
		const fields = bind(
			searchResultsSnapshotFromInstance(instance, false, args.indexed),
		);
		if (!optimized) eligible = ids;
		const columns = new Map<string, SearchSortColumn>();
		for (const [uuid, field] of fields) {
			if (args.sorted.has(uuid)) columns.set(uuid, field.sortValues(ids));
			else display.set(uuid, field);
		}
		return columns;
	};
	return {
		projectSort,
		projectRows(rows: readonly CaseRowWithCalculated[]) {
			const page = display.size
				? displayedRows(rows, display, eligible)
				: [...rows];
			if (!failures?.size) return page;
			return page.map((row) => {
				const errors = failures.get(row.case_id);
				return errors ? { ...row, androidSearchCellErrors: errors } : row;
			});
		},
	};
}

type ResultField = {
	read: (id: string) => string;
	sortValues: (ids: readonly string[]) => SearchSortColumn;
};
type ResultFields = ReadonlyMap<string, ResultField>;
type ResultCalls = Map<string, { value?: XPathRuntimeValue }>;

/** The evaluator keeps each aggregate's actual boundaries. A roster can
 * overlap another roster or a case name in the rendered text, so searching
 * that text cannot recover the original pieces. Keep comparison, including
 * Unicode folding and blank placement, entirely in Postgres. */
function sortColumn(
	read: (id: string) => readonly XPathTextPart[] | string,
	ids: readonly string[],
): SearchSortColumn {
	const cells: Record<string, SearchSortCell> = Object.create(null);
	const failedIds: string[] = [];
	const shared: string[] = [];
	const indices = new Map<string, number>();
	for (const id of ids) {
		const value = read(id);
		// AsyncEntity's catch returns the diagnostic without normalizing
		// it. A successful formula can return that same text.
		if (typeof value === "string") {
			failedIds.push(id);
			cells[id] = value;
			continue;
		}
		const parts: (number | string)[] = [];
		let literal = "";
		for (const piece of value) {
			if (typeof piece === "string" || piece.shared.length < 128) {
				literal += typeof piece === "string" ? piece : piece.shared;
				continue;
			}
			if (literal) parts.push(literal);
			literal = "";
			let index = indices.get(piece.shared);
			if (index === undefined) {
				index = shared.length;
				indices.set(piece.shared, index);
				shared.push(piece.shared);
			}
			parts.push(index);
		}
		if (!parts.length) cells[id] = literal;
		else {
			if (literal) parts.push(literal);
			cells[id] = parts;
		}
	}
	return { cells, shared, ...(failedIds.length && { failedIds }) };
}

/** The store returns the sort fields with the page. Only then do we know
 * which other cells to keep. A transformed roster can produce a different
 * long string on every case, so check each eligible case once and discard
 * off-page text immediately. All fields share the same captured response. */
function displayedRows(
	rows: readonly CaseRowWithCalculated[],
	fields: ResultFields,
	eligible?: readonly string[],
) {
	const page = rows.map((row) => ({
		...row,
		calculated: { ...row.calculated },
	}));
	const read = (id: string, row?: (typeof page)[number]) => {
		for (const [uuid, field] of fields) {
			const value = field.read(id);
			if (row) row.calculated[uuid] = value;
		}
	};
	if (eligible) {
		const byId = new Map(page.map((row) => [row.case_id, row]));
		for (const id of eligible) read(id, byId.get(id));
	} else {
		for (const row of page) read(row.case_id, row);
	}
	return page;
}

/** Evaluate the native Results branch over the captured query. Android has
 * the result instance and the worker restore. It has no submitted prompt
 * instance. An evaluated read of that instance fails through Preview's
 * ordinary native data refusal. */
export async function projectAndroidSearchResultColumns(
	args: Projection & LoadResultWorld,
): Promise<CaseRowWithCalculated[]> {
	if (!args.columns.length || !args.rows.length) return [...args.rows];
	const bind = await prepareResultFields(args);
	return displayedRows(args.rows, bind(args.results));
}

// Only pure calls may share a result. This leaves clocks, entropy, current()
// and position() alone, and still finds an invariant count inside a mixed
// expression such as concat(case_name, count(...)).
const stableCalls = new Set([
	"true",
	"false",
	"not",
	"if",
	"cond",
	"coalesce",
	"boolean",
	"string",
	"number",
	"int",
	"double",
	"string-length",
	"lower-case",
	"upper-case",
	"starts-with",
	"ends-with",
	"contains",
	"selected",
	"count-selected",
	"selected-at",
	"distinct-values",
	"sum",
	"min",
	"max",
	"count",
	"join",
	"join-chunked",
	"concat",
]);

/** A filtered case step opens the whole roster. An unfiltered case step
 * can bind to the current case's multiplicity (applyContextualPathStep).
 * Inside a filter, a relative field reads that candidate, but current()
 * can still reach the outer row. Nothing here evaluates a branch. */
export function planAndroidResultColumn(wire: WireExpr, instance: string) {
	const calls = new Set<string>();
	type Scope = "constant" | "roster" | "row";
	function visit(expr: WireExpr, predicate: boolean): Scope {
		if (expr.k === "str" || expr.k === "num") return "constant";
		if (expr.k === "path") {
			const [root, cases] = expr.steps;
			const roster =
				expr.root.k === "instance" &&
				expr.root.decl.id === instance &&
				root?.name === "results" &&
				cases?.name === "case" &&
				cases.predicates.length > 0;
			if (!roster && !(predicate && expr.root.k === "context")) return "row";
			if (wireChildren(expr).some((child) => visit(child, true) === "row"))
				return "row";
			return roster ? "roster" : "constant";
		}
		const operands = wireChildren(expr).map((child) => visit(child, predicate));
		if (!operands.length && expr.k !== "call") return "row";
		if (expr.k === "call" && !stableCalls.has(expr.fn)) return "row";
		if (operands.includes("row")) return "row";
		if (!operands.includes("roster")) return "constant";
		if (!predicate && expr.k === "call")
			calls.add(serializeWire(expr, { target: "suite" }).text);
		return "roster";
	}
	visit(wire, false);
	const text = serializeWire(wire, { target: "suite" }).text;
	return {
		bind(
			slots: ResultCalls,
			context: (id: string) => EvalContext,
			timeZone?: string,
			optimizedSource?: (id: string) => string,
		): ResultField {
			const shared: ResultCalls = new Map();
			for (const call of calls) {
				const slot = slots.get(call) ?? {};
				slots.set(call, slot);
				shared.set(call, slot);
			}
			const rowContext = (id: string): EvalContext => {
				const row = context(id);
				const result = {
					calls: shared.size ? shared : undefined,
					observations: 0,
					caseVersion: 0,
				};
				return {
					...row,
					result,
					observeVolatile(name, args, read) {
						result.observations++;
						return row.observeVolatile?.(name, args, read) ?? read();
					},
				};
			};
			// AsyncEntity.evaluateField and evaluateSortData use the same
			// diagnostic as text. Only a reached, unloaded Search instance
			// takes this path. Ordinary lists and Details propagate the error.
			const fieldValue = <T>(id: string, run: () => T): T | string => {
				try {
					return evaluateInDeviceZone(timeZone, run);
				} catch (error) {
					if (
						!optimizedSource ||
						!(error instanceof XPathInvalidPathError) ||
						!error.missingReference
					)
						throw error;
					return `<invalid xpath: The problem was located in ${optimizedSource(id)}:\nInstance referenced by ${error.missingReference} has not been loaded>`;
				}
			};
			const read = (id: string) =>
				fieldValue(id, () => xpathToString(evaluate(text, rowContext(id))));
			const pieces = (id: string) =>
				fieldValue(id, () =>
					shared.size
						? evaluateResultTextParts(text, rowContext(id))
						: [xpathToString(evaluate(text, rowContext(id)))],
				);
			return { read, sortValues: (ids) => sortColumn(pieces, ids) };
		},
	};
}

async function prepareResultFields(
	args: ResultColumns & LoadResultWorld,
	failures?: Map<string, string[]>,
) {
	const { doc, menu, columns, locale } = args;
	const calculations = columns.flatMap((column) => {
		const value = column.searchResultCalculation;
		return value
			? [
					{
						column,
						value,
						expression: caseCalculation(
							{ ...column, expression: value.expression },
							locale,
						),
					},
				]
			: [];
	});
	const { session, caseDatabase, lookup } = await args.loadWorld(
		calculations.map(({ expression }) => expression),
	);
	const searchResultsInstance = searchStorageInstance({
		inlineSearch: moduleFormsReadSearch(menu),
		resultsName: menu.searchResultsName,
	});
	const bindings = detailBindings(doc, menu);
	const optionsFor = (naming?: LookupWireNaming) => ({
		menu,
		expressions: moduleExpressionContexts(doc, menu.uuid, naming),
		bindings: {
			...bindings,
			...(naming && { lookup: { naming, instanceScope: "suite" as const } }),
		},
		target: "suite" as const,
	});
	const runtime = optionsFor(lookup?.naming);
	const sources = calculations.map(({ column, value, expression }) => {
		const wire = resultCalculationExpressionWire(expression, {
			...runtime,
			columnUuid: column.uuid,
			branch: "search-result",
		});
		// Text.evaluate names the outer template, including its translated
		// variables where the suite prints the expression directly.
		let source: string | undefined;
		const template = () => {
			if (column.texts === undefined || column.visibleInList === false)
				return "$calculated_property";
			if (source !== undefined) return source;
			// The printed template can name a table used only by the ordinary
			// calculation. Reuse the list's complete naming snapshot (App Test
			// already has it) without loading rows or evaluating that branch.
			const options = {
				...(args.templateNaming ? optionsFor(args.templateNaming) : runtime),
				columnUuid: column.uuid,
			};
			const result = resultCalculationExpressionWire(value.expression, {
				...options,
				branch: "search-result",
			});
			const full = value.searchOnly
				? result
				: resultCalculationChoice(
						result,
						resultCalculationExpressionWire(column.expression, {
							...options,
							root: "casedb",
						}),
					);
			const variants = caseTextKeyVariants(full, column.texts);
			source = serializeWire(bindCaseTextVariables(full, variants), {
				target: "suite",
			}).text;
			return source;
		};
		return {
			uuid: column.uuid,
			optimizedSource: failures
				? (id: string) => {
						const columns = failures.get(id);
						if (columns) columns.push(column.uuid);
						else failures.set(id, [column.uuid]);
						return template();
					}
				: undefined,
			...planAndroidResultColumn(wire, searchResultsInstance),
		};
	});
	return (results: SearchResultsSnapshot): ResultFields => {
		const fields = new Map<string, ResultField>();
		const instances = secondaryXPathInstances({
			session,
			caseDatabase,
			caseTypes: doc.caseTypes ?? undefined,
			organization: doc,
			searchResults: results,
			searchResultsInstance,
			lookupData: lookup ?? null,
			includeFixtureAliases: true,
		});
		const nodes = new Map(
			instances
				.get(searchResultsInstance)
				?.root()
				.children("results")[0]
				?.children("case")
				.map((node) => [String(node.attributes("case_id")[0]?.value()), node]),
		);
		const slots: ResultCalls = new Map();
		const context = (id: string): EvalContext => {
			const contextNode = nodes.get(id);
			if (!contextNode)
				throw new Error("Search returned a row outside its result instance.");
			return {
				contextNode,
				contextPath: contextNode.path,
				position: undefined,
				getValue: () => undefined,
				resolveXPathInstance: (id) => instances.get(id),
				invokeGeneratedFunction: invokeGeneratedJavaRosaFunction,
				dayNumberEpoch: dayNumberEpochOf(session),
			};
		};
		for (const { uuid, bind, optimizedSource } of sources)
			fields.set(uuid, bind(slots, context, args.timeZone, optimizedSource));
		return fields;
	};
}
