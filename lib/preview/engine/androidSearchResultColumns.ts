import {
	MAX_LIST_REPLAYS,
	presentSearchResultText,
	type TermBindings,
} from "@/lib/case-store";
import type {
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
import { caseDbInstance } from "@/lib/commcare/xpath/wire/instances";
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
import { functionNames } from "@/lib/domain/expression/vocabulary/functions";
import { searchResultCalculationCanRun } from "@/lib/domain/searchResultDetail";
import { xpathToString } from "../xpath/coerce";
import { evaluateInDeviceZone } from "../xpath/coreDays";
import {
	evaluateResultTextParts,
	evaluateRuntime,
	type XPathTextPart,
} from "../xpath/evaluator";
import { invokeGeneratedJavaRosaFunction } from "../xpath/generatedJavaRosaFunctions";
import {
	coreXPathMessage,
	type XPathRuntimeValue,
} from "../xpath/runtimeValues";
import { dayNumberEpochOf, type EvalContext } from "../xpath/types";
import {
	caseCalculation,
	loadExpressionLookupData,
} from "./caseDataBindingHelpers";
import type { CaseRowWithCalculated } from "./caseDataBindingTypes";
import type { CaseListOrderLocale } from "./caseListOrder";
import { PreviewDataRefusal, previewDataRefusalOf } from "./dataRefusal";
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
	/** Use the current screen's bindings, never values saved with the response. */
	bindings: Pick<TermBindings, "viewerLocation" | "detailLanguage"> | undefined;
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
	lookup?: PreviewLookupData;
} & (
	| { caseDatabase: CaseDatabaseSnapshot }
	| {
			caseDatabase: Pick<CaseDatabaseSnapshot, "workerGroups" | "locations">;
			loadDeviceCases: () => Promise<CaseDatabaseSnapshot>;
	  }
);
type LoadResultWorld = {
	loadWorld: (
		expressions: readonly Expression[],
	) => ResultWorld | Promise<ResultWorld>;
};
type Authorized = {
	appId: string;
	context: Extract<AuthorizedPreviewContext, { kind: "ready" }>;
	loadDeviceCases: () => Promise<CaseDatabaseSnapshot>;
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
	const { appId, doc, context, loadDeviceCases } = args;
	return {
		async loadWorld(expressions) {
			const lookup = await loadExpressionLookupData(context.scope, expressions);
			const locations = expressions.some(expressionReadsPlaces)
				? await workerLocationFixture(appId, doc, context.identity.personaUuid)
				: undefined;
			return {
				lookup,
				session: previewSessionValues(context.identity, context.device),
				loadDeviceCases,
				caseDatabase: {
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
	const projectSort: ProjectSearchSort = function* (instance, ids) {
		const fields = bind(
			searchResultsSnapshotFromInstance(instance, false, args.indexed),
		);
		if (!optimized) eligible = ids;
		for (const [uuid, field] of fields) {
			if (args.sorted.has(uuid)) yield [uuid, field.sortValues(ids)] as const;
			else display.set(uuid, field);
		}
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
type ResultCalls = Map<string, { value?: XPathRuntimeValue; failure?: Error }>;

/** The evaluator keeps each aggregate's actual boundaries. A roster can
 * overlap another roster or a case name in the rendered text, so searching
 * that text cannot recover the original pieces. Keep comparison, including
 * Unicode folding and blank placement, entirely in Postgres. */
function sortColumn(
	read: (id: string) => readonly XPathTextPart[] | string,
	ids: readonly string[],
): SearchSortColumn {
	const shared: string[] = [];
	const indices = new Map<string, number>();
	const pack = (value: readonly XPathTextPart[]): SearchSortCell => {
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
		if (!parts.length) return literal;
		if (literal) parts.push(literal);
		return parts;
	};
	// A case-dependent transformation can still produce a roster-sized
	// literal for every row. Bound the in-memory batch by UTF-16 units
	// plus one complete cell. The store budgets actual serialized bytes.
	let position = 0;
	const next = (): SearchSortColumn => {
		const cells: Record<string, SearchSortCell> = Object.create(null);
		const failedIds: string[] = [];
		let units = 0;
		while (position < ids.length && units < 256 * 1024) {
			const id = ids[position++];
			const value = read(id);
			// A successful formula can return the exact diagnostic text.
			if (typeof value === "string") failedIds.push(id);
			const cell = typeof value === "string" ? value : pack(value);
			cells[id] = cell;
			units += id.length;
			if (typeof cell === "string") units += cell.length;
			else
				for (const part of cell)
					units += typeof part === "string" ? part.length : 1;
		}
		return {
			cells,
			shared,
			...(failedIds.length > 0 && { failedIds }),
			...(position < ids.length && { next }),
		};
	};
	return next();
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
			const value = presentSearchResultText(field.read(id));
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

// A pure wrapper such as translate() can produce another roster-sized
// string. Share it under the same conditions as its input. Path roots
// and installed handlers have their own context. Core's effect flag
// also leaves out position's row and encryption's fresh IV.
const stableCalls: ReadonlySet<string> = new Set(
	functionNames(
		(row, name) =>
			row.surface.kind === "core" &&
			row.effect === "pure" &&
			name !== "position" &&
			name !== "encrypt-string",
	),
);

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
				let visits: Map<string, number> | undefined;
				const result = {
					calls: shared.size ? shared : undefined,
					observations: 0,
					caseVersion: 0,
					// Core reads a fresh clock for now() and today(). Count
					// only actual observations inside fallbacks, separately
					// for each occurrence and each predicate candidate.
					observe(offset: number, path: string) {
						visits ??= new Map();
						const key = `${offset}:${path}`;
						const count = visits.get(key) ?? 0;
						if (count >= 2 ** MAX_LIST_REPLAYS)
							throw new PreviewDataRefusal({ kind: "list-replay-limit" });
						visits.set(key, count + 1);
						result.observations++;
					},
				};
				return { ...row, result };
			};
			// AsyncEntity.evaluateField and evaluateSortData catch only Core
			// XPathExceptions. Text.evaluate gives them the outer template's
			// source, even when a variable in that template failed.
			const fieldValue = <T>(id: string, run: () => T): T | string => {
				try {
					return evaluateInDeviceZone(timeZone, run);
				} catch (error) {
					const message = coreXPathMessage(error);
					if (message === undefined) throw error;
					if (!optimizedSource) {
						// Existing missing-instance refusals already name the data.
						if (previewDataRefusalOf(error)) throw error;
						throw new PreviewDataRefusal({
							kind: "android-result-calculation",
						});
					}
					return `<invalid xpath: The problem was located in ${optimizedSource(id)}:\n${message}>`;
				}
			};
			// Text.ensureCacheIsParsed wraps the result in string() before
			// reading it, including a provisional sequence or Java null.
			const asText = (id: string) =>
				xpathToString(evaluateRuntime(text, rowContext(id)));
			const pieces = (id: string) =>
				fieldValue(id, () =>
					shared.size
						? evaluateResultTextParts(text, rowContext(id))
						: [asText(id)],
				);
			// Unsorted fields can still run for every eligible case. Reuse the
			// same roster pieces here, including a fixed translation of one.
			const read = (id: string) => {
				const value = pieces(id);
				if (typeof value === "string") return value;
				let display = "";
				for (const part of value)
					display += typeof part === "string" ? part : part.shared;
				return display;
			};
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
							args.bindings?.detailLanguage,
						),
					},
				]
			: [];
	});
	const world = await args.loadWorld(
		calculations.map(({ expression }) => expression),
	);
	const { session, lookup } = world;
	// EntityLoaderHelper and EntityDetailFragment both install Android's
	// here() handler. It returns empty text until the device has a fix.
	const invokeGeneratedFunction: NonNullable<
		EvalContext["invokeGeneratedFunction"]
	> = (name, values) =>
		name === "here" && values.length === 0
			? { kind: "handled", value: args.bindings?.viewerLocation ?? "" }
			: invokeGeneratedJavaRosaFunction(name, values);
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
	// An ordinary property can belong to the returned case. Only the
	// compiled Results branch knows which paths reach the device instead.
	const databaseId = caseDbInstance().id;
	function readsCases(node: WireExpr): boolean {
		return (
			(node.k === "path" &&
				node.root.k === "instance" &&
				node.root.decl.id === databaseId) ||
			wireChildren(node).some(readsCases)
		);
	}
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
			readsDeviceCases: readsCases(wire),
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
	const records = !sources.some((source) => source.readsDeviceCases)
		? { rows: [], indices: [] }
		: "loadDeviceCases" in world
			? await world.loadDeviceCases()
			: world.caseDatabase;
	const caseDatabase = {
		...records,
		locations: world.caseDatabase.locations,
		workerGroups: world.caseDatabase.workerGroups,
	};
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
				invokeGeneratedFunction,
				dayNumberEpoch: dayNumberEpochOf(session),
			};
		};
		for (const { uuid, bind, optimizedSource } of sources)
			fields.set(uuid, bind(slots, context, args.timeZone, optimizedSource));
		return fields;
	};
}
