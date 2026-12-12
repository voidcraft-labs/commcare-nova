import type {
	CaseRowWithCalculated,
	CaseStore,
	ProjectSearchSort,
	SearchResultInstance,
	SearchSortValues,
} from "@/lib/case-store/store";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import { detailBindings } from "@/lib/commcare/suite/case-list/detailBindings";
import { resultCalculationExpressionWire } from "@/lib/commcare/suite/case-list/resultDetailText";
import { searchStorageInstance } from "@/lib/commcare/suite/case-search/types";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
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
import { dayNumberEpochOf } from "../xpath/types";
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
	const evaluateFields = await prepareResultFields(args);
	const snapshot = (instance: SearchResultInstance) =>
		searchResultsSnapshotFromInstance(instance, false, args.indexed);
	const projectSort: ProjectSearchSort = (instance, ids) =>
		evaluateFields(snapshot(instance), ids, (uuid) => args.sorted.has(uuid));
	return {
		projectSort,
		projectRows(
			rows: readonly CaseRowWithCalculated[],
			instance: SearchResultInstance,
		) {
			if (args.columns.every(({ uuid }) => args.sorted.has(uuid)))
				return [...rows];
			return displayedRows(
				rows,
				evaluateFields(
					snapshot(instance),
					rows.map((row) => row.case_id),
					(uuid) => !args.sorted.has(uuid),
				),
			);
		},
	};
}

function displayedRows(
	rows: readonly CaseRowWithCalculated[],
	fields: SearchSortValues,
) {
	return rows.map((row) => {
		const calculated = { ...row.calculated };
		for (const [uuid, values] of fields) calculated[uuid] = values[row.case_id];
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
	const evaluateFields = await prepareResultFields(args);
	return displayedRows(
		args.rows,
		evaluateFields(
			args.results,
			args.rows.map((row) => row.case_id),
		),
	);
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
	const sources = calculations.map(({ uuid, expression }) => ({
		uuid,
		text: serializeWire(
			resultCalculationExpressionWire(expression, {
				columnUuid: uuid,
				menu,
				expressions: moduleContexts,
				bindings,
				target: "suite",
				branch: "search-result",
			}),
			{ target: "suite" },
		).text,
	}));
	return (
		results: SearchResultsSnapshot,
		ids: readonly string[],
		include?: (uuid: string) => boolean,
	): SearchSortValues => {
		const fields = new Map<string, Record<string, string>>();
		const selected = sources.filter(({ uuid }) => !include || include(uuid));
		if (!selected.length) return fields;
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
		for (const { uuid, text } of selected) {
			const values: Record<string, string> = Object.create(null);
			for (const id of ids) {
				const contextNode = nodes.get(id);
				if (!contextNode)
					throw new Error("Search returned a row outside its result instance.");
				values[id] = evaluateInDeviceZone(args.timeZone, () =>
					xpathToString(
						evaluate(text, {
							contextNode,
							contextPath: contextNode.path,
							position: undefined,
							getValue: () => undefined,
							resolveXPathInstance: (id) => instances.get(id),
							invokeGeneratedFunction: invokeGeneratedJavaRosaFunction,
							dayNumberEpoch: dayNumberEpochOf(session),
						}),
					),
				);
			}
			fields.set(uuid, values);
		}
		return fields;
	};
}
