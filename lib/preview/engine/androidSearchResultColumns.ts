import {
	MAX_LIST_REPLAYS,
	presentSearchResultText,
	type TermBindings,
} from "@/lib/case-store";
import type {
	ProjectSearchSort,
	ReadSearchSortCell,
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
import {
	resultCalculationChoice,
	resultCalculationExpressionWire,
} from "@/lib/commcare/suite/case-list/resultDetailText";
import { distanceSortXpath } from "@/lib/commcare/suite/case-list/sortKeys";
import { searchStorageInstance } from "@/lib/commcare/suite/case-search/types";
import { w } from "@/lib/commcare/xpath/wire/builders";
import { caseDbInstance } from "@/lib/commcare/xpath/wire/instances";
import {
	serializeWire,
	wireChildren,
} from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr, WirePath } from "@/lib/commcare/xpath/wire/tree";
import {
	type BlueprintDoc,
	type CaseListOrderPlan,
	type Column,
	type Module,
	moduleFormsReadSearch,
} from "@/lib/domain";
import { caseSortDistanceValue } from "@/lib/domain/caseListOrder";
import { detailTabForColumn } from "@/lib/domain/detailTabs";
import type { Expression } from "@/lib/domain/expression";
import { functionNames } from "@/lib/domain/expression/vocabulary/functions";
import { androidResultCalculation } from "@/lib/domain/searchResultDetail";
import { xpathToString } from "../xpath/coerce";
import { evaluateInDeviceZone } from "../xpath/coreDays";
import {
	evaluateResultTextParts,
	evaluateRuntime,
	type XPathTextPart,
} from "../xpath/evaluator";
import { invokeGeneratedJavaRosaFunction } from "../xpath/generatedJavaRosaFunctions";
import { javaRosaDistance } from "../xpath/javaRosaGeo";
import {
	coreXPathMessage,
	isXPathFunctionInputError,
	XPathFunctionArgumentError,
} from "../xpath/runtimeValues";
import {
	dayNumberEpochOf,
	type EvalContext,
	type XPathResultSlot,
} from "../xpath/types";
import {
	caseCalculation,
	loadExpressionLookupData,
} from "./caseDataBindingHelpers";
import type { CaseRowWithCalculated } from "./caseDataBindingTypes";
import type { CaseListLoading } from "./caseListFilterFields";
import {
	androidSearchListColumns,
	type CaseListOrderLocale,
} from "./caseListOrder";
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
	deferDisplay?: boolean;
	/** The same physical detail that supplies ordering and quick filtering.
	 * Named tile slots can lose the source field's cache and defer flags. */
	loading?: CaseListLoading;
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
	doc: BlueprintDoc,
	plan?: CaseListOrderPlan,
): Calculated[] {
	if (screen === "list") return androidSearchListColumns(doc, menu, plan);
	return (menu.caseListConfig?.columns ?? []).filter(
		(column): column is Calculated =>
			column.kind === "calculated" &&
			androidResultCalculation(menu, column) !== undefined &&
			column.visibleInDetail !== false &&
			!detailTabForColumn(menu.caseListConfig, column.uuid)?.rowSource,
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
 * NodeEntityFactory evaluates every field. AndroidAsyncNodeEntityFactory
 * primes a cache-enabled detail in the foreground, where Core's
 * AsyncNodeEntityFactory.setUnCachedData skips only lazy fields. A list
 * with deferral alone does no priming. All optimized lists use AsyncEntity's
 * XPath catch regardless of which fields were primed. */
export async function prepareAndroidSearchResultPage(
	args: ListProjection & LoadResultWorld,
) {
	const { loading } = args;
	const failures = loading ? new Map<string, string[]>() : undefined;
	const bind = await prepareResultFields(args, failures, args.sorted);
	const display = new Map<string, ResultField>();
	const deferred = new Map<string, ReadSearchSortCell>();
	let foreground: ForegroundFields | undefined;
	const projectSort: ProjectSearchSort = function* (instance, ids) {
		const fields = bind(
			searchResultsSnapshotFromInstance(instance, false, args.indexed),
		);
		if (!loading || loading.cacheEnabled) foreground = { ids, fields: [] };
		for (const [uuid, field] of fields) {
			if (!args.sorted.has(uuid)) {
				display.set(uuid, field);
				if (!loading?.deferred.has(uuid)) foreground?.fields.push(field);
				continue;
			}
			const column = field.sortValues(ids);
			if (!args.deferDisplay) yield [uuid, column] as const;
			else
				yield [
					uuid,
					{
						...column,
						deferDisplay(read: ReadSearchSortCell) {
							deferred.set(uuid, read);
						},
					},
				] as const;
		}
	};
	return {
		projectSort,
		projectRows(rows: readonly CaseRowWithCalculated[]) {
			const page =
				display.size || deferred.size
					? displayedRows(rows, display, foreground, deferred)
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
	check: (id: string) => void;
	sortValues: (ids: readonly string[]) => SearchSortColumn;
};
type ResultCell = { parts: readonly XPathTextPart[]; failed?: true };
type ResultFields = ReadonlyMap<string, ResultField>;
type ForegroundFields = { ids: readonly string[]; fields: ResultField[] };
type ResultCache = Map<string, XPathResultSlot>;

/** The evaluator keeps each aggregate's actual boundaries. A roster can
 * overlap another roster or a case name in the rendered text, so searching
 * that text cannot recover the original pieces. Keep comparison, including
 * Unicode folding and blank placement, entirely in Postgres. */
function sortColumn(
	read: (id: string) => ResultCell,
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
			if (value.failed) failedIds.push(id);
			const cell = pack(value.parts);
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
	foreground?: ForegroundFields,
	deferred?: ReadonlyMap<string, ReadSearchSortCell>,
) {
	const page = rows.map((row) => {
		const calculated = { ...row.calculated };
		if (deferred) {
			for (const [uuid, read] of deferred)
				calculated[uuid] = read(calculated[uuid]);
		}
		return { ...row, calculated };
	});
	if (!fields.size) return page;
	const read = (row: (typeof page)[number]) => {
		for (const [uuid, field] of fields)
			row.calculated[uuid] = presentSearchResultText(field.read(row.case_id));
	};
	if (foreground?.fields.length) {
		const byId = new Map(page.map((row) => [row.case_id, row]));
		for (const id of foreground.ids) {
			const row = byId.get(id);
			if (row) read(row);
			else for (const field of foreground.fields) field.check(id);
		}
	} else {
		for (const row of page) read(row);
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

/** TreeUtilities can compare a leading attribute with a path relative to
 * the displayed row. A literal can precede another such test. The ordinary
 * related-row exclusion ends that batch before any authored predicate. */
function comparesWithDisplayedCase(predicates: readonly WireExpr[]) {
	for (const test of predicates) {
		if (
			test.k !== "cmp" ||
			(test.op !== "=" && test.op !== "!=") ||
			test.left.k !== "path" ||
			test.left.root.k !== "context" ||
			test.left.steps[0]?.axis !== "attribute"
		)
			break;
		if (test.right.k === "path") return true;
		if (test.right.k !== "str") break;
	}
	return false;
}

/** caseElement always supplies these children. A missing custom property,
 * by contrast, can acquire a blank node when another field reads its
 * scalar value. Neither attributes nor links under index change that way. */
const fixedCaseChildren = new Set([
	"case_name",
	"date_opened",
	"last_modified",
	"index",
	"attachment",
]);
function fixedDeviceRead(path: WirePath) {
	if (
		path.root.k !== "context" ||
		path.steps.some((step) => step.predicates.length || step.axis === "parent")
	)
		return false;
	const first = path.steps.find((step) => step.axis !== "self");
	return (
		!first ||
		first.axis === "attribute" ||
		(first.axis === "child" &&
			!!first.name &&
			fixedCaseChildren.has(first.name))
	);
}

/** A filtered case step opens the whole roster. An unfiltered case step
 * can bind to the current case's multiplicity (applyContextualPathStep).
 * Inside a filter, a relative field reads that candidate, but current()
 * can still reach the outer row. Nothing here evaluates a branch. */
export function planAndroidResultColumn(
	wire: WireExpr,
	instance: string,
	onInputError?: () => never,
) {
	const sharedExpressions = new Set<string>();
	const projections: WireExpr[] = [];
	type Scope = "constant" | "roster" | "row";
	function visit(
		expr: WireExpr,
		predicate?: "results" | "device",
		counted = false,
	): Scope {
		if (expr.k === "str" || expr.k === "num") return "constant";
		if (expr.k === "path") {
			if (predicate === "device")
				return fixedDeviceRead(expr) ? "constant" : "row";
			const [root, cases] = expr.steps;
			// This instance is separate from the displayed row, so even
			// the unfiltered count opens the whole restore. Share only
			// its owning count, never a deferred reference or projection.
			const device =
				counted &&
				!predicate &&
				expr.root.k === "instance" &&
				expr.root.decl.id === caseDbInstance().id &&
				expr.steps.length === 2 &&
				root.axis === "child" &&
				root.name === "casedb" &&
				!root.predicates.length &&
				cases.axis === "child" &&
				cases.name === "case";
			const roster =
				expr.root.k === "instance" &&
				expr.root.decl.id === instance &&
				root?.name === "results" &&
				cases?.name === "case" &&
				cases.predicates.length > 0;
			if (!device && !roster && !(predicate && expr.root.k === "context"))
				return "row";
			if ((device || roster) && comparesWithDisplayedCase(cases.predicates))
				return "row";
			if (
				wireChildren(expr).some(
					(child) => visit(child, device ? "device" : "results") === "row",
				)
			)
				return "row";
			if (roster && !predicate) projections.push(expr);
			return device || roster ? "roster" : "constant";
		}
		const start = projections.length;
		const count = expr.k === "call" && expr.fn === "count";
		const operands = wireChildren(expr).map((child) =>
			visit(child, predicate, count),
		);
		if (!operands.length && expr.k !== "call") return "row";
		if (expr.k === "call" && !stableCalls.has(expr.fn)) return "row";
		if (operands.includes("row")) return "row";
		if (!operands.includes("roster")) return "constant";
		if (!predicate && expr.k === "call") {
			// The call already keeps its result. Don't also retain the
			// potentially much larger nodesets that supplied its arguments.
			projections.length = start;
			sharedExpressions.add(serializeWire(expr, { target: "suite" }).text);
		}
		return "roster";
	}
	visit(wire);
	for (const path of projections)
		sharedExpressions.add(serializeWire(path, { target: "suite" }).text);
	const text = serializeWire(wire, { target: "suite" }).text;
	return {
		bind(
			slots: ResultCache,
			context: (id: string) => EvalContext,
			timeZone?: string,
			optimizedSource?: (id: string) => string,
			distanceFrom?: string,
		): ResultField {
			const shared: ResultCache = new Map();
			for (const expression of sharedExpressions) {
				const slot = slots.get(expression) ?? {};
				slots.set(expression, slot);
				shared.set(expression, slot);
			}
			const rowContext = (id: string): EvalContext => {
				const row = context(id);
				let visits: Map<string, number> | undefined;
				const result = {
					cache: shared.size ? shared : undefined,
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
			const pieces = (id: string): ResultCell => {
				try {
					// Text.ensureCacheIsParsed wraps the result in string().
					const parts = evaluateInDeviceZone(timeZone, () =>
						shared.size
							? evaluateResultTextParts(text, rowContext(id))
							: [xpathToString(evaluateRuntime(text, rowContext(id)))],
					);
					if (distanceFrom === undefined) return { parts };
					// HQ's distance sort binds the field as text, then uses
					// distanceSortXpath. The display keeps the coordinates.
					let point = "";
					for (const part of parts)
						point += typeof part === "string" ? part : part.shared;
					if (!point) return { parts: ["2147483647"] };
					try {
						const metres = javaRosaDistance(point, distanceFrom);
						return { parts: [xpathToString(Math.floor(metres + 0.5))] };
					} catch (error) {
						if (!(error instanceof XPathFunctionArgumentError)) throw error;
						if (optimizedSource && coreXPathMessage(error) !== undefined)
							throw error;
						throw new PreviewDataRefusal({ kind: "invalid-case-location" });
					}
				} catch (error) {
					const message = coreXPathMessage(error);
					if (message === undefined) {
						// A bad Java array index, for example, stops the list
						// even when an XPathException would stay in one cell.
						if (isXPathFunctionInputError(error)) onInputError?.();
						throw error;
					}
					if (!optimizedSource) {
						// Existing missing-instance refusals already name the data.
						if (previewDataRefusalOf(error)) throw error;
						throw new PreviewDataRefusal({
							kind: "android-result-calculation",
						});
					}
					// A failed aggregate can quote an entire roster. Keep the
					// cached body separate from each cell's own template.
					const prefix = `<invalid xpath: The problem was located in ${optimizedSource(id)}:\n`;
					const cached =
						message.length >= 128 &&
						shared.values().some((slot) => slot.failure === error);
					return {
						failed: true,
						parts: [prefix, cached ? { shared: message } : message, ">"],
					};
				}
			};
			// Foreground loading still evaluates off-page fields. Check literal
			// pieces and each shared value once without constructing off-page
			// strings or repeatedly scanning a whole roster.
			const checked = new Set<string>();
			const check = (id: string) => {
				for (const part of pieces(id).parts) {
					if (typeof part === "string") presentSearchResultText(part);
					else if (!checked.has(part.shared)) {
						presentSearchResultText(part.shared);
						checked.add(part.shared);
					}
				}
			};
			const read = (id: string) => {
				let display = "";
				for (const part of pieces(id).parts)
					display += typeof part === "string" ? part : part.shared;
				return display;
			};
			return { read, check, sortValues: (ids) => sortColumn(pieces, ids) };
		},
	};
}

async function prepareResultFields(
	args: ResultColumns & LoadResultWorld,
	failures?: Map<string, string[]>,
	sorted?: ReadonlySet<string>,
) {
	const { doc, menu, columns, locale } = args;
	const calculations = columns.flatMap((column) => {
		const value = androidResultCalculation(menu, column);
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
		// The ordinary inline slot uses its authored prompt names. A separate
		// Results formula uses the request keys, which may differ.
		const resultWire = (formula: Expression, options: typeof runtime) =>
			resultCalculationExpressionWire(formula, {
				...options,
				columnUuid: column.uuid,
				...(column.searchResultCalculation
					? { branch: "search-result" as const }
					: { root: searchResultsInstance }),
			});
		const wire = resultWire(expression, runtime);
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
			const result = resultWire(value.expression, options);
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
		const distance = caseSortDistanceValue(column.uuid);
		const sortDistance = sorted?.has(distance);
		let distanceTemplate: string | undefined;
		const failed = (id: string) => {
			if (!failures) return;
			const columns = failures.get(id);
			if (columns) columns.push(column.uuid);
			else failures.set(id, [column.uuid]);
		};
		return {
			uuid: column.uuid,
			readsDeviceCases: readsCases(wire),
			distance: sortDistance ? distance : undefined,
			optimizedSource: failures
				? (id: string, sort = false) => {
						// Quick Filter needs the sort's own failure, even
						// when the template and the sort both failed.
						if (!sortDistance || sort) failed(id);
						if (!sort) return template();
						distanceTemplate ??= serializeWire(
							distanceSortXpath(w.calculatedPropertyVar()),
							{
								target: "suite",
							},
						).text;
						return distanceTemplate;
					}
				: undefined,
			...planAndroidResultColumn(wire, searchResultsInstance, () => {
				throw new PreviewDataRefusal({ kind: "android-result-calculation" });
			}),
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
		// Pending device records project timestamps to calendar days while
		// the case instance is built, before any field reads them.
		const instances = evaluateInDeviceZone(args.timeZone, () =>
			secondaryXPathInstances({
				session,
				caseDatabase,
				caseTypes: doc.caseTypes ?? undefined,
				organization: doc,
				searchResults: results,
				searchResultsInstance,
				lookupData: lookup ?? null,
				includeFixtureAliases: true,
			}),
		);
		const nodes = new Map(
			instances
				.get(searchResultsInstance)
				?.root()
				.children("results")[0]
				?.children("case")
				.map((node) => [String(node.attributes("case_id")[0]?.value()), node]),
		);
		const slots: ResultCache = new Map();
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
		for (const { uuid, bind, optimizedSource, distance } of sources) {
			fields.set(uuid, bind(slots, context, args.timeZone, optimizedSource));
			if (distance)
				fields.set(
					distance,
					bind(
						slots,
						context,
						args.timeZone,
						optimizedSource && ((id) => optimizedSource(id, true)),
						args.bindings?.viewerLocation ?? "",
					),
				);
		}
		return fields;
	};
}
