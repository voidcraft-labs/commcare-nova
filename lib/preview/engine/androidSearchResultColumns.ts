import type { CaseRowWithCalculated, CaseStore } from "@/lib/case-store/store";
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
import { workerLocationFixture } from "./workerLocationFixture";
import {
	type CaseDatabaseSnapshot,
	type SearchResultsSnapshot,
	secondaryXPathInstances,
} from "./xpathInstances";

type Calculated = Extract<Column, { kind: "calculated" }>;
type Projection = {
	doc: BlueprintDoc;
	menu: Module;
	columns: readonly Calculated[];
	rows: readonly CaseRowWithCalculated[];
	results: SearchResultsSnapshot;
	locale?: CaseListOrderLocale;
	timeZone?: string;
};
type ResultWorld = {
	session: PreviewSearchSessionValues;
	caseDatabase: CaseDatabaseSnapshot;
	lookup?: PreviewLookupData;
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
	args: Projection & {
		appId: string;
		store: Pick<CaseStore, "readDeviceCaseDatabase">;
		context: Extract<AuthorizedPreviewContext, { kind: "ready" }>;
		deviceCasePatch?: CaseDatabaseSnapshot;
	},
) {
	const { appId, doc, store, context, deviceCasePatch } = args;
	return projectAndroidSearchResultColumns({
		...args,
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
	});
}

/** Evaluate the native Results branch over the captured query. Android has
 * the result instance and the worker restore. It has no submitted prompt
 * instance. An evaluated read of that instance fails through Preview's
 * ordinary native data refusal. */
export async function projectAndroidSearchResultColumns(
	args: Projection & {
		loadWorld: (
			expressions: readonly Expression[],
		) => ResultWorld | Promise<ResultWorld>;
	},
): Promise<CaseRowWithCalculated[]> {
	const { doc, menu, columns, rows, results, locale } = args;
	if (!columns.length || !rows.length) return [...rows];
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
	return rows.map((row) => {
		const contextNode = nodes.get(row.case_id);
		if (!contextNode)
			throw new Error("Search returned a row outside its result instance.");
		const calculated = { ...row.calculated };
		for (const { uuid, text } of sources)
			calculated[uuid] = evaluateInDeviceZone(args.timeZone, () =>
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
		return { ...row, calculated };
	});
}
