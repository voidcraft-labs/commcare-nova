import type {
	CaseRowWithCalculated,
	CaseStore,
	ProjectSearchSort,
	SearchResultInstance,
	SearchSortCell,
	SearchSortColumn,
} from "@/lib/case-store/store";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import { detailBindings } from "@/lib/commcare/suite/case-list/detailBindings";
import { resultCalculationExpressionWire } from "@/lib/commcare/suite/case-list/resultDetailText";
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
import type { Expression } from "@/lib/domain/expression";
import { columnRunsOnResults } from "@/lib/domain/expression/detailRowScope";
import { searchResultCalculationCanRun } from "@/lib/domain/searchResultDetail";
import { xpathToString } from "../xpath/coerce";
import { evaluateInDeviceZone } from "../xpath/coreDays";
import { evaluate } from "../xpath/evaluator";
import { invokeGeneratedJavaRosaFunction } from "../xpath/generatedJavaRosaFunctions";
import type { XPathRuntimeValue } from "../xpath/runtimeValues";
import { dayNumberEpochOf, type EvalContext } from "../xpath/types";
import {
	caseCalculation,
	loadExpressionLookupData,
} from "./caseDataBindingHelpers";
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

/** Core orders the entire eligible list by its displayed fields. Load the
 * worker's world before the transaction, then evaluate only the sort
 * fields on that response. The store returns them with the page, leaving
 * the other fields to be evaluated on just the rows the page shows. */
export async function prepareAndroidSearchResultPage(
	args: ListProjection & LoadResultWorld,
) {
	const bind = await prepareResultFields(args);
	let captured:
		| { instance: SearchResultInstance; fields: ResultFields }
		| undefined;
	const fieldsFor = (instance: SearchResultInstance) => {
		if (captured === undefined || captured.instance !== instance)
			captured = {
				instance,
				fields: bind(
					searchResultsSnapshotFromInstance(instance, false, args.indexed),
				),
			};
		return captured.fields;
	};
	const projectSort: ProjectSearchSort = (instance, ids) => {
		const columns = new Map<string, SearchSortColumn>();
		for (const [uuid, field] of fieldsFor(instance))
			if (args.sorted.has(uuid)) columns.set(uuid, field.sortValues(ids));
		return columns;
	};
	return {
		projectSort,
		projectRows(
			rows: readonly CaseRowWithCalculated[],
			instance: SearchResultInstance,
		) {
			if (args.columns.every(({ uuid }) => args.sorted.has(uuid)))
				return [...rows];
			return displayedRows(rows, fieldsFor(instance), args.sorted);
		},
	};
}

type ResultField = {
	read: (id: string) => string;
	sortValues: (ids: readonly string[]) => SearchSortColumn;
};
type ResultFields = ReadonlyMap<string, ResultField>;
type ResultCalls = Map<string, { value?: XPathRuntimeValue }>;

/** Keep a joined roster out of each row's payload, even when a different
 * name precedes or follows it. Splitting exact substrings leaves comparison,
 * including Unicode folding and blank placement, entirely to Postgres. */
function sortColumn(
	read: ResultField["read"],
	calls: ResultCalls,
	ids: readonly string[],
): SearchSortColumn {
	const cells: Record<string, SearchSortCell> = Object.create(null);
	const shared: string[] = [];
	const longestFirst: number[] = [];
	for (const id of ids) {
		const value = read(id);
		// A lazy branch may reach a new aggregate in a later row. Keep
		// short values on the ordinary JSON lookup path.
		for (const slot of calls.values())
			if (
				typeof slot.value === "string" &&
				slot.value.length >= 128 &&
				!shared.includes(slot.value) &&
				value.includes(slot.value)
			) {
				// A shorter join may occur inside the roster or across the
				// boundary with a case's own text. Match the whole roster first.
				// Only reorder the indices: earlier cells already refer to them.
				longestFirst.push(shared.length);
				shared.push(slot.value);
				longestFirst.sort((a, b) => shared[b].length - shared[a].length);
			}
		if (!shared.length) {
			cells[id] = value;
			continue;
		}
		let parts: (number | string)[] = [value];
		for (const index of longestFirst) {
			const text = shared[index];
			parts = parts.flatMap((part): (number | string)[] =>
				typeof part === "number" || !part.includes(text)
					? [part]
					: part
							.split(text)
							.flatMap((piece, i) => (i === 0 ? [piece] : [index, piece])),
			);
		}
		cells[id] = parts.length === 1 ? value : parts;
	}
	return { cells, shared };
}

function displayedRows(
	rows: readonly CaseRowWithCalculated[],
	fields: ResultFields,
	sorted?: ReadonlySet<string>,
) {
	return rows.map((row) => {
		const calculated = { ...row.calculated };
		for (const [uuid, field] of fields)
			if (!sorted?.has(uuid)) calculated[uuid] = field.read(row.case_id);
		return { ...row, calculated };
	});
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
		): ResultField {
			const shared: ResultCalls = new Map();
			for (const call of calls) {
				const slot = slots.get(call) ?? {};
				slots.set(call, slot);
				shared.set(call, slot);
			}
			const read = (id: string) =>
				evaluateInDeviceZone(timeZone, () =>
					xpathToString(
						evaluate(text, {
							...context(id),
							sharedResultCalls: shared.size ? shared : undefined,
						}),
					),
				);
			return { read, sortValues: (ids) => sortColumn(read, shared, ids) };
		},
	};
}

async function prepareResultFields(args: ResultColumns & LoadResultWorld) {
	const { doc, menu, columns, locale } = args;
	const calculations = columns.flatMap((column) => {
		const value = column.searchResultCalculation;
		return value
			? [
					{
						uuid: column.uuid,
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
	const moduleContexts = moduleExpressionContexts(
		doc,
		menu.uuid,
		lookup?.naming,
	);
	const bindings = {
		...detailBindings(doc, menu),
		...(lookup && {
			lookup: { naming: lookup.naming, instanceScope: "suite" as const },
		}),
	};
	const sources = calculations.map(({ uuid, expression }) => {
		const wire = resultCalculationExpressionWire(expression, {
			columnUuid: uuid,
			menu,
			expressions: moduleContexts,
			bindings,
			target: "suite",
			branch: "search-result",
		});
		return { uuid, ...planAndroidResultColumn(wire, searchResultsInstance) };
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
		for (const { uuid, bind } of sources)
			fields.set(uuid, bind(slots, context, args.timeZone));
		return fields;
	};
}
