import { workerLookupSchemas } from "@/lib/case-store/sql/compileLookup";
import { dateRetypeOverwrite } from "@/lib/domain/caseRetype";
import { connectActivitySites } from "@/lib/domain/connectActivitySites";
import type { ConnectSubmissionProgram } from "@/lib/domain/connectSubmissionFacts";
import { USERCASE_CASE_TYPE } from "@/lib/domain/usercase";
import { operationFormFieldRefs } from "./caseOperationInputs";
import {
	datumOwnerPredicate,
	joinDatumOwnerPredicate,
} from "./completedSearchRequest";
import { verifySubmissionCaseCalculations } from "./evaluateForm";
import { caseCalculationRoots } from "./formWorkerHistory";
import {
	type CaseCalculationVerification,
	requireNoCaseCalculations,
} from "./verifyCaseCalculationAnswers";
import {
	type PreviewLookupScope,
	readPreviewLookup,
} from "./workerLookupScope";
import type { CompletedFormSearch } from "./xpathInstances";
// lib/preview/engine/caseDataBindingHelpers.ts
//
// Server-only I/O helpers the running-app view's data binding wraps
// in Server Actions. Each helper accepts a `CaseStore` parameter so
// tests inject a per-test store directly, while production binds one at
// the request boundary via `gatedCaseStore` (the membership-gated
// `withProjectContext` constructor in this module) from
// `./caseDataBinding.ts`. Splitting from the Server Action module is
// required — Next.js's `"use server"` boundary forbids non-action
// exports in the same module.
//
// Helpers return `CaseRow` directly so consumers read the JSONB
// `properties` document the same way `applySchemaChange` and the
// predicate compiler do. The only coercion is `caseRowToFormPreload`
// at the form-engine boundary, which lives in
// `./caseDataBindingClient.ts` — the client-bundle-safe mirror of
// this module — because it has no `CaseStore` dependency.
//
// Doc-store projections + typed-error mappers live in
// `./caseDataBindingClient.ts` so client components can
// value-import them without dragging the case-store's Cloud SQL
// connector graph into their bundle. The `"use server"` action
// layer composes both modules.

import "server-only";

import { version as uuidVersion, validate as validateUuid } from "uuid";
import { detailTabOrderPriorities } from "@/lib/commcare/suite/case-list/detailTabOrder";
import { workerDistanceValueId } from "@/lib/domain";
import {
	entryOperationCaseType,
	formEntryRecord,
	menuEmittedAdvanced,
	ownFormChoice,
	sharedWorkerTarget,
} from "@/lib/domain/advancedEntryDatums";
import {
	bareRead,
	basicCaseSlots,
	basicOwnExternalIdDayValue,
	basicOwnNameCalendarDay,
	basicOwnPropertyCalendarDay,
	caseSlotFacts,
	externalIdCalendarDayField,
} from "@/lib/domain/basicCaseSlots";
import { caseContextLine } from "@/lib/domain/caseFormContext";
import {
	caseColumnRestingKey,
	shortColumnDisplay,
} from "@/lib/domain/caseListOrder";
import {
	caseNameUsesSavedRequired,
	caseNameUsesSavedValidation,
} from "@/lib/domain/caseScalarTextGuard";
import {
	availableDetailTabs,
	columnReadsDetailTabRow,
} from "@/lib/domain/detailTabs";
import { needsCaseDatumNodeTest } from "@/lib/domain/expression/caseDatumNodeTest";
import { detailColumnRowScope } from "@/lib/domain/expression/detailRowScope";
import { textHeldBesideNumberWriteIndexes } from "@/lib/domain/expression/textHeldBesideNumber";
import type { ScalarHeld } from "@/lib/domain/expression/typeChecker";
import { formContentUuid } from "@/lib/domain/formEntryCases";
import {
	loadUpdateKey,
	updateSourcesByLoad,
	writesFixedTextColumn,
} from "@/lib/domain/forms";
import { moduleFormsReadSearch } from "@/lib/domain/modules";
import { locationPropertiesOf } from "@/lib/domain/organization";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import { needsDevicePrimaryTree } from "./deviceInstanceTemplate";
import type { FormOpeningProjection } from "./formOpeningSnapshot";
import {
	restoreOpeningCases,
	restoreOpeningLookup,
} from "./formOpeningSnapshot";
import {
	caseOperationProgramLookupTableIds,
	collectConfigLookupTableIds,
} from "./lookupTableReferences";

export {
	caseOperationProgramLookupTableIds,
	collectConfigLookupTableIds,
} from "./lookupTableReferences";

import { createHash } from "node:crypto";
import type { AppCapability } from "@/lib/auth/projectRoles";
import type {
	ApplySubmissionArgs,
	CaseOperationProgram,
	CaseQueryReading,
	CaseRow,
	CaseRowWithCalculated,
	CaseStore,
	SortKey as CaseStoreSortKey,
	DeviceCaseDatabase,
	EnvelopeCaseOperation,
	LookupTableSchemas,
	OpeningReadSet,
	OperationScopeIterations,
	OrdinarySubmissionAction,
	QueryArgs,
	RelatedRead,
	RestoreScope,
	SearchPopulation,
	SubmissionReceiptIdentity,
	TermBindings,
} from "@/lib/case-store";
import { buildCaseTypeMap, withProjectContext } from "@/lib/case-store";
import {
	CaptureSubmissionRejectedError,
	CasePropertiesValidationError,
	SchemaNotSyncedError,
} from "@/lib/case-store/errors";
import { CaseSearchUnavailableError } from "@/lib/case-store/searchRequest";
import type {
	ProjectSearchSort,
	SearchResultInstance,
} from "@/lib/case-store/store";
import {
	appendedRootCaseOperations,
	formSharingPlan,
	planFormCaseWire,
} from "@/lib/commcare/casePlacementPlan";
import {
	type LookupWireNaming,
	lookupWireNaming,
} from "@/lib/commcare/lookup/naming";
import { planPlacements } from "@/lib/commcare/placement";
import { advancedLoadDatumId } from "@/lib/commcare/session";
import {
	collectFieldLocations,
	sharedCaseUpdateLeaves,
} from "@/lib/commcare/xform/caseOps";
import {
	generatedNodePaths,
	planGeneratedNodes,
} from "@/lib/commcare/xform/generatedNodes";
import { formNodeProjection } from "@/lib/commcare/xpath/formNodeProjection";
import { resolveAppScope } from "@/lib/db/appAccess";
import { loadApp } from "@/lib/db/apps";
import { materializeCaseStoreSchemas } from "@/lib/db/materializeCaseStoreSchemas";
import type { AppDoc } from "@/lib/db/types";
import {
	analyzeCaseOperationTargetOrder,
	caseEffectLayout,
	caseOperationDependencyUuids,
	caseOperationRepeatScopes,
} from "@/lib/doc/caseOperationOrder";
import { deepEqual } from "@/lib/doc/deepEqual";
import { entryPointRequirements } from "@/lib/doc/entryPointProjection";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import {
	asUuid,
	type BlueprintDoc,
	type CaseListComparator,
	type CaseListConfig,
	type CaseListOrderPlan,
	type CaseListSingleFieldOrder,
	type CaseListSortKey,
	type CaseOperation,
	type CaseOperationWrite,
	type CasePlacement,
	type CaseProperty,
	type CaseTileGrouping,
	type CaseType,
	type Column,
	type ColumnVia,
	caseDeclarationNamed,
	caseListColumnRuns,
	caseListPickedOrders,
	caseOperationRunsPerSelectedCase,
	casePropertyIn,
	caseSelectionCardinality,
	caseSelectionMaximum,
	caseSortDistanceValue,
	caseWriteValueField,
	columnPropertyCaseType,
	creationLaunchSchema,
	DATE_COUNT_DAYS,
	entryPointByUuid,
	type Form,
	type FormType,
	isCaptureFieldKind,
	isParentUserWritePath,
	type LanguageTag,
	type Module,
	operationWithSharedLookups,
	orderedCaseOperations,
	orderedColumns,
	organizationLevelsOf,
	ownCaseOperationHasEffects,
	parentUserWriteCaseTypes,
	searchInputRequestKey,
	searchInputRuntimeValueType,
	suppliedCreationIssue,
	TIME_SINCE_UNIT_DAYS,
	type Uuid,
} from "@/lib/domain";
import { ancestorLink } from "@/lib/domain/advancedModule";
import {
	CAPTURE_EXTENSIONS_BY_KIND,
	captureContentType,
	committedCapturePath,
} from "@/lib/domain/captureFormats";
import { directLinkEffects } from "@/lib/domain/caseLinkOwners";
import {
	basicOwnUpdate,
	captureLinkSavedBy,
	caseWriteCalendarDayRead,
	formCaseWriteViews,
} from "@/lib/domain/caseWriteViews";
import { entryNewCaseKeyNumbering } from "@/lib/domain/entryCaseIdentity";
import type { Expression, Term } from "@/lib/domain/expression";
import {
	ancestorPath,
	concat,
	dateCoerce,
	eq,
	formatDate,
	ifExpr,
	isBlank,
	literal,
	multiSelectAny,
	prop,
	relationStep,
	switchCase,
	switchExpr,
	term,
} from "@/lib/domain/expression/builders";
import { choiceValue } from "@/lib/domain/expression/choiceValue";
import {
	expressionFacts,
	formExpressionFacts,
} from "@/lib/domain/expression/context";
import { compilerBugMessage } from "@/lib/domain/expression/errors";
import { mapExpressionAst } from "@/lib/domain/expression/mapAst";
import { scalarRepeatPathFrom } from "@/lib/domain/expression/openingRepeat";
import { resolveRelationDestination } from "@/lib/domain/expression/relationDestination";
import { effectiveFilterForEmission } from "@/lib/domain/expression/simplify";
import { isExpression } from "@/lib/domain/expression/types";
import {
	drawsPerCaseRowCheck,
	mayDeferCaseCalculation,
} from "@/lib/domain/expression/vocabulary/caseRowDraws";
import {
	capturesDeviceLocation,
	deviceLocationSchema,
} from "@/lib/domain/locationCapture";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import { rewriteExpressionSlotValues } from "@/lib/domain/referenceSlots";
import { generatedCaseTypes } from "@/lib/domain/saveToCaseActions";
import { searchResultCaseValue } from "@/lib/domain/searchResultCaseValue";
import {
	androidResultCalculation,
	searchResultCalculationCanRun,
} from "@/lib/domain/searchResultDetail";
import { log } from "@/lib/logger";
import type { CaseListSortChoice } from "../caseListSortMenu";
import { tileResultsColumns } from "../caseTileRendering";
import { previewPlatformRules } from "../platform";
import { javaTrim } from "../xpath/javaString";
import type { CaptureSubmissionProjection } from "./captureSubmissionValidation";
import type {
	CaseQueryConstraintSource,
	LoadCaseDataResult,
	LoadCasesResult,
	LoadFilterPreviewResult,
	ParentCaseSelection,
	PinnedCaseDisplay,
	PopulateSampleCasesResult,
	SubmissionAnswerEntry,
	SubmissionMutation,
	SubmissionOperationAnswers,
	SubmissionWireMutation,
} from "./caseDataBindingTypes";
import type { CaseListLoading } from "./caseListFilterFields";
import {
	type CaseListOrderLocale,
	previewCaseListOrderLocale,
} from "./caseListOrder";
import { operationOwnerMovesToPlace } from "./dataRefusal";
import { entryCreatedCaseKeys } from "./entrySessionData";
import { previewSessionValues, type ResolvedPreviewIdentity } from "./identity";
import { type PreviewLookupData, previewLookupData } from "./lookupEvaluation";
import type { PreviewDevice } from "./previewDevice";
import { resolveRestoreScope, type WorkerRestoreScope } from "./restoreScope";
import {
	bindSearchInputValuesInPredicate,
	composeRuntimeFilter,
	type SearchInputValues,
	withSearchInputExpressionValues,
} from "./runtimeBindings";
import type { SearchCsqlQuery } from "./searchCsqlRuntime";
import { workerPlaceIds } from "./workerLocationFixture";
import { PREVIEW_UNKNOWN_WORKER_KEYS } from "./workerSessionKeys";
import type { CaseDatabaseSnapshot } from "./xpathInstances";

/**
 * Default row count for `populateSampleCasesAction`. 30 rows is
 * enough to fill the running-app list with variety without making
 * the bulk-insert noticeable. Exported so tests using
 * `seedSampleCases` directly match production.
 */
export const SAMPLE_CASE_DEFAULT_COUNT = 30;

/** The calculated columns the running app evaluates (`caseListColumnRuns`):
 * every one of a list with no tile layout, hidden ones included, since each
 * is a field of the short detail. A calculation no runtime evaluates remains
 * fully valid but contributes no query projection. */
export function caseCalculation(
	column: Extract<Column, { kind: "calculated" }>,
	locale?: CaseListOrderLocale,
	// Android evaluates Results outside SQL. Bind $lang alongside the
	// translated pieces, leaving the authored template for diagnostics.
	detailLanguage?: string,
): Expression {
	if (!column.texts?.length && detailLanguage === undefined)
		return column.expression;
	const labels = new Map(
		column.texts?.map((piece) => [
			piece.uuid,
			locale?.calculationText(column, piece) ?? piece.label,
		]),
	);
	return mapExpressionAst(column.expression, {
		mapExpression: (node) => {
			if (node.kind === "detail-language" && detailLanguage !== undefined)
				return term(literal(detailLanguage));
			if (node.kind !== "case-text") return undefined;
			const label = labels.get(node.textUuid);
			if (label === undefined)
				throw new Error("A calculated field lost its translated text.");
			// The runtime preserves a blank locale string as one nonbreaking space.
			return term(literal(label || "\u00a0"));
		},
	});
}

/** A completed Search can supply its values outside the case query, from
 * the captured Android response or from the selected row's saved values.
 * Omit every such local formula, including fields only the other screen
 * displays. Evaluating one before replacing it can fail the whole read. */
export function projectedSearchColumns(
	menu: Module,
	platform: PreviewDevice["platform"],
): ReadonlySet<string> {
	const device =
		previewPlatformRules(platform).searchResultCalculations ===
		"returned-records";
	return new Set(
		(menu.caseListConfig?.columns ?? []).flatMap((column) =>
			column.kind === "calculated" &&
			(device
				? androidResultCalculation(menu, column) !== undefined
				: searchResultCalculationCanRun(menu, column))
				? [column.uuid]
				: [],
		),
	);
}

function runtimeCalculatedColumns(
	config: CaseListConfig | undefined,
	locale: CaseListOrderLocale | undefined,
	scope: "record" | "completed-search" | "detail",
	{
		resultSearchAnswers,
		projectedSearchColumns,
		inlineSearch,
	}: {
		resultSearchAnswers?: ReadonlyMap<Uuid, string | null>;
		projectedSearchColumns?: ReadonlySet<string>;
		inlineSearch?: boolean;
	} = {},
	order?: CaseStoreOrder,
) {
	if (!config) return undefined;
	// Independent sort values belong only to the short detail. Opening a
	// record by ID must not evaluate them, including rules a tile dropped.
	const sorts =
		scope === "detail"
			? []
			: (order?.plan.calculations.map(({ sort }) => sort) ??
				config.calculatedSorts ??
				[]);
	const columns = config.columns.filter(
		(column): column is Extract<Column, { kind: "calculated" }> =>
			column.kind === "calculated" &&
			!projectedSearchColumns?.has(column.uuid) &&
			(!column.inlineResultProperty || scope === "completed-search") &&
			caseListColumnRuns(column, config) &&
			!columnReadsDetailTabRow(config, column),
	);
	return [
		...columns.flatMap((column) => {
			const result = column.searchResultCalculation;
			const submitted =
				result && resultSearchAnswers && scope === "completed-search";
			const local =
				scope !== "completed-search" &&
				searchResultCaseValue(column, inlineSearch ?? order?.inlineSearch);
			// A local list has no receipt to prepare. A calculation placed
			// only on Details first runs when the worker opens the case.
			if (
				(local || result?.searchOnly) &&
				scope === "record" &&
				shortColumnDisplay(config, column) === "absent"
			)
				return [];
			const expression = submitted ? result.expression : local;
			return [
				{
					...column,
					expression: caseCalculation(
						expression ? { ...column, expression } : column,
						locale,
					),
					...(submitted && { resultSearchAnswers }),
					...(local && result && { localResultCalculation: true as const }),
				},
			];
		}),
		...config.columns.flatMap((column) =>
			(column.kind === "id-mapping" || column.kind === "image-map") &&
			caseListColumnRuns(column, config)
				? column.mapping.flatMap((row) =>
						row.when && row.uuid
							? [
									{
										uuid: row.uuid,
										expression: ifExpr(
											row.when,
											term(literal("1")),
											term(literal("")),
										),
										deviceText: true as const,
									},
								]
							: [],
					)
				: [],
		),
		...sorts.map((rule) => ({
			uuid: rule.uuid,
			expression: rule.expression,
			deviceText: true as const,
			orderCalculation: true as const,
			...(order?.deferSortWaits &&
				mayDeferCaseCalculation(rule.expression) && {
					deferredWait: true as const,
				}),
		})),
		...(config.detailTabs ?? []).flatMap((tab) =>
			tab.displayCondition
				? [{ uuid: tab.uuid, expression: tab.displayCondition }]
				: [],
		),
	];
}

/** Project the related values a list or its Details reads under the columns'
 * UUIDs. A tile can also order by a hidden property without displaying it. */
function runtimeRelatedReads(
	config: CaseListConfig | undefined,
	caseType: string,
	plan?: CaseListOrderPlan,
): RelatedRead[] | undefined {
	if (config === undefined) return undefined;
	// The quick filter reads even an unranked sort. A named template can
	// move a sort to another slot, or drop it for a duplicate expression.
	const physical = plan?.workerSortFields;
	const ruleColumns =
		physical && new Set(physical.map((slot) => slot.ruleColumn));
	const distanceKeys = new Set(
		plan?.fields.flatMap(({ key }) =>
			key?.kind === "distance-property" &&
			(!ruleColumns || ruleColumns.has(key.column))
				? [key.column]
				: [],
		),
	);
	return config.columns.flatMap((column): RelatedRead[] => {
		if (column.kind === "calculated") return [];
		if (columnReadsDetailTabRow(config, column)) return [];
		if (
			column.sort === undefined &&
			!ruleColumns?.has(column.uuid) &&
			!caseListColumnRuns(column, config)
		)
			return [];
		const distance =
			column.kind === "worker-distance" &&
			(column.visibleInDetail !== false ||
				(column.visibleInList !== false && !column.notOnList));
		const projected = !!(column.via || column.readFrom || column.showOwner);
		if (!distance && !projected) return [];
		const expression = term(
			column.readFrom
				? column.workerPropertyUuid
					? {
							kind: "session-user-property",
							userPropertyUuid: column.workerPropertyUuid,
							source: "worker-record",
						}
					: {
							kind: "session-user",
							field: column.field,
							source: "worker-record",
						}
				: column.via === undefined
					? prop(caseType, column.field)
					: {
							kind: "prop",
							caseType,
							property: column.field,
							via: { kind: "ancestor", via: column.via },
							readReached: true,
						},
		);
		const reads: RelatedRead[] = [];
		if (projected)
			reads.push({
				uuid: column.uuid,
				expression,
				...(column.showOwner && { showOwner: column.showOwner }),
			});
		if (distance)
			reads.push({
				uuid: workerDistanceValueId(column.uuid),
				expression,
				display: "distance",
				...(distanceKeys.has(column.uuid) && {
					distanceSortId: caseSortDistanceValue(column.uuid),
				}),
				...(column.showOwner && { showOwner: column.showOwner }),
			});
		return reads;
	});
}

/**
 * The half of a case read that every reader in this file builds identically:
 * which tenant and case type, the schemas the compiler casts against, the
 * runtime bindings, the lookup definitions, the predicate, and the restore.
 *
 * It exists because that field list kept being retyped. Each reader built its
 * own object literal, so an OPTIONAL field added to one was silently absent
 * from the others, and the type system had nothing to say — an absent optional
 * field is a valid object. That is not hypothetical: the restore scope itself,
 * and then the count behind the restore's reveal, were each added to the flat
 * reader and each silently skipped the grouped one. The grouped list kept
 * rendering, looked right, and disagreed with the ungrouped list beside it.
 *
 * A reader's job is now to say what is DIFFERENT about its read — how the rows
 * are ordered, windowed, grouped, or deliberately unrestricted — and nothing
 * else. A field added here reaches every reader at once.
 *
 * `restoreScope` rides along rather than being passed separately, so an
 * authoring surface is restore-free because its own arguments carry no
 * restore, not because its call site remembered to leave it out.
 */
function caseReadCore(
	args: {
		readonly appId: string;
		readonly caseType: string;
		readonly reading: CaseQueryReading;
		readonly caseIds?: readonly string[];
		readonly parentCase?: ParentCaseSelection;
		readonly caseTypeSchemas?: ReadonlyMap<string, CaseType>;
		readonly bindings?: TermBindings;
		readonly lookupTableSchemas?: LookupTableSchemas;
		readonly restoreScope?: RestoreScope;
		readonly deviceCasePatch?: DeviceCaseDatabase;
		readonly searchPopulation?: SearchPopulation;
		readonly searchResultStorage?: QueryArgs["searchResultStorage"];
		readonly caseListConfig?: CaseListConfig;
		readonly filterBeforeSort?: true;
	},
	predicate: Expression | undefined,
	datumNodeTest?: Expression,
	openCaseDatum = args.restoreScope !== undefined ||
		args.caseListConfig !== undefined,
) {
	return {
		appId: args.appId,
		caseType: args.caseType,
		additionalCaseTypes: args.caseListConfig?.additionalCaseTypes,
		reading: args.reading,
		caseIds: args.caseIds,
		parentCases: args.parentCase,
		caseTypeSchemas: args.caseTypeSchemas,
		bindings: args.bindings,
		lookupTableSchemas: args.lookupTableSchemas,
		predicate,
		...(openCaseDatum && { openCaseDatum: true as const }),
		...(datumNodeTest === undefined ? {} : { datumNodeTest }),
		knownInputs: caseReadInputs(args.caseListConfig),
		restoreScope: args.restoreScope,
		deviceCasePatch: args.deviceCasePatch,
		searchPopulation: args.searchPopulation,
		...(args.searchPopulation &&
			args.searchResultStorage && {
				searchResultStorage: args.searchResultStorage,
			}),
		...(args.filterBeforeSort && { filterBeforeSort: true as const }),
	};
}

function caseReadInputs(config?: CaseListConfig) {
	return config?.searchInputs.map((input) => ({
		uuid: input.uuid,
		name: input.name,
		data_type: searchInputRuntimeValueType(input),
	}));
}

function runningCasePredicate(args: Parameters<typeof readCases>[1]) {
	return composeQueryPredicate({
		...args,
		parameters: args.searchPopulation?.request?.parameters,
		unsentPrompts: args.searchPopulation?.request?.unsentPrompts,
	});
}

/** EntityDatum.getEntityFromID checks the datum, without comparing display
 * keys. Keep the submitted Search and its cutoff in front of that check. */
export function runningCaseMembershipQuery(
	args: Parameters<typeof readCases>[1],
) {
	const { predicate, datumNodeTest } = runningCasePredicate(args);
	return caseReadCore(args, predicate, datumNodeTest);
}

/** The worker's entire Results query before its transport page. */
export function runningCaseSelectionQuery(
	args: Parameters<typeof readCases>[1],
) {
	return {
		...runningCaseMembershipQuery(args),
		sort: buildCaseStoreSortKeys(
			args.order,
			args.caseType,
			args.searchPopulation?.request ? args : undefined,
		),
	};
}

/**
 * The empty answer, built once for every reader that can produce one.
 *
 * Three call sites reach this: the flat reader's counted-zero and its
 * stale-page repair, and the grouped reader's no-groups exit. They differ
 * only in how many cases the restore left visible, so that is the only
 * thing they pass.
 *
 * It is one function because the last field added here was added three
 * times and landed twice — the restore reveal reached the flat reader's
 * two exits and missed the grouped one, which is the failure this shape
 * removes rather than documents. A reader that returns empty says the same
 * thing about why, or the grouped list and the ungrouped list beside it
 * disagree about a population they both measured correctly.
 */
async function emptyCaseResult(
	store: Pick<CaseStore, "query" | "count" | "queryGrouped">,
	args: Parameters<typeof readCases>[1],
	composedQuery: ComposedCaseQuery,
	/** The read's normalized page, or `undefined` for the unpaged caller.
	 *  It gates the reveal for the same reason the flat reader gated it:
	 *  the form's auto-selection read draws nothing, so a whole-tenant
	 *  count would buy a field no one looks at. The grouped reader always
	 *  has one. */
	page: { readonly offset: number; readonly limit: number } | undefined,
	/** Cases the restore leaves visible — the baseline the tenant-wide
	 *  count is compared against. Zero when nothing was matched at all. */
	restricted: number,
): Promise<LoadCasesResult> {
	const authoredMatchingCount =
		composedQuery.constraintSource === "worker-search"
			? await countAuthoredCasePopulation(store, args)
			: undefined;
	const outside =
		page === undefined
			? undefined
			: await casesOutsideRestore(store, args, composedQuery, restricted);
	return {
		kind: "empty",
		constraintSource: composedQuery.constraintSource,
		...(authoredMatchingCount !== undefined && { authoredMatchingCount }),
		...(outside !== undefined && { outsideRestoreCount: outside }),
	};
}

/**
 * Read an optional bounded window of one case type for the bound tenant,
 * projecting each `caseListConfig.columns` calc-arm column's expression as a
 * SELECT slot. Running Results always supplies a page; the current form
 * auto-selection consumer omits it for a complete candidate read. An empty bounded worker query
 * also reports the authored-only population so the UI can name Search versus
 * Cases available as the real cause.
 *
 * The running-app case-list shows the live module's
 * `caseListConfig.columns`, including `kind: "calculated"` columns.
 * Per the case-store contract calc values are SQL-projected once
 * per row, keyed by `column.uuid`, and surface on
 * `row.calculated[uuid]` — the running-app preview reads the slot
 * directly through `evaluateColumnValue`. No AST evaluator runs on
 * the JS side.
 *
 * `caseListConfig` + `caseTypeSchemas` are both optional: callers
 * without a config (registration forms loading raw rows for
 * inspection) pass neither and receive rows with empty
 * `calculated: {}` maps; callers with a config thread the columns
 * + filter + sort into the single `store.query(...)` call.
 * `caseTypeSchemas` is the case-store's actual schema-resolution
 * dependency — the term compiler reads each `prop` term's
 * `data_type` from the map to pick the column cast — so the helper
 * accepts the narrow shape directly. The Server Action at
 * `./caseDataBinding.ts` does the `BlueprintDoc → ReadonlyMap`
 * conversion once at the request edge via `buildCaseTypeMap`.
 *
 * `inputValues` carries the running-app surface's per-search-input
 * typed values. `composeQueryPredicate` AND-composes the runtime
 * contribution with `caseListConfig.filter` into the single predicate
 * that flows to `store.query(...)`. The per-arm dispatch (simple-arm
 * modes, advanced-arm substitution, range, multi-select-contains)
 * lives in `composeRuntimeFilter` in `./runtimeBindings.ts`.
 * `excludedOwnerIds` is the already-evaluated advanced search value. It joins
 * that same predicate rather than being post-filtered in JavaScript, so limits,
 * sort order, and empty-state semantics all see the truthful population.
 */
export async function readCases(
	...args: Parameters<typeof readCaseListPopulation>
): Promise<LoadCasesResult> {
	const result = await readCaseListPopulation(...args);
	const request = args[1];
	if (
		request.reading.columns === "casedb" &&
		!request.datumOrder &&
		result.kind === "rows" &&
		result.rows.some((row) => row.deviceInvalidOpenedOn)
	)
		return {
			kind: "data-refused",
			reason: { kind: "invalid-case-opened-date" },
		};
	return result;
}

function sortedResultColumns(sort: readonly CaseStoreSortKey[]) {
	const sorted = new Set<string>();
	for (const key of sort)
		if (key.kind === "projected-search") sorted.add(key.valueId);
	return sorted;
}

async function readCaseListPopulation(
	store: Pick<CaseStore, "query" | "count" | "queryGrouped"> &
		Partial<
			Pick<
				CaseStore,
				| "querySearchResults"
				| "queryAutomaticSelection"
				| "queryAndroidCalloutMatches"
			>
		>,
	args: {
		appId: string;
		caseType: string;
		/** What the read stands for (`lib/domain/expression/temporalType.ts`):
		 *  a search's population reads `SEARCH_READING`, the worker's device
		 *  `CASEDB_READING`, whatever else the module offers. */
		reading: CaseQueryReading;
		/** Whether the platform Preview plays clusters a grouped tile list
		 *  (`lib/preview/platform.ts`, `tileGrouping`): Web Apps reads and
		 *  pages it by groups, Android draws an ordinary list in sort order,
		 *  paged and counted by cases. */
		tileGrouping: "grouped" | "flat";
		searchResultStorage?: QueryArgs["searchResultStorage"];
		androidMatches?: {
			readonly recordKey?: import("@/lib/case-store/store").AndroidCalloutRecordKey;
			readonly values: ReadonlyMap<string, string>;
		};
		caseIds?: readonly string[];
		caseTypeSchemas?: ReadonlyMap<string, CaseType>;
		caseListConfig?: CaseListConfig;
		/** The list's order plan and the language its keys read. A selection
		 *  check can carry the plan but never needs to execute it. */
		order?: CaseStoreOrder;
		/** The worker's quick filter precedes Web Apps comparisons. */
		filterBeforeSort?: true;
		parentCase?: ParentCaseSelection;
		inputValues?: SearchInputValues;
		resultSearchAnswers?: ReadonlyMap<Uuid, string | null>;
		/** A search's `_xpath_query` rows, folded with what the device worked
		 *  out (`searchCsqlRuntime.ts::foldSearchCsql`). Present, they stand
		 *  for the search condition and the advanced inputs' predicates, and
		 *  the device list's own condition never applies. Every searched read
		 *  carries them, an unrestricted one as `match-all`. */
		searchCsql?: SearchCsqlQuery;
		bindings?: TermBindings;
		/** Rows-free lookup definition types for the compiler's
		 * `table-lookup`/`table-column` arms — required whenever the
		 * composed predicate / calc columns carry a lookup carrier
		 * (`collectConfigLookupTableIds` + `loadLookupTableSchemas`
		 * derive it at the action boundary). */
		lookupTableSchemas?: LookupTableSchemas;
		excludedOwnerIds?: readonly string[];
		authoredExcludedOwnerIds?: readonly string[];
		listOwnerClause?: boolean;
		page?: { offset: number; limit: number };
		/** Read in the device's datum order and skip screen-only calculations. */
		datumOrder?: true;
		/** The authored maximum for an automatic device selection. */
		automaticMaximum?: number;
		boundedFlatClose?: true;
		/**
		 * Read as this worker's device would. Passed by the RUNNING preview and
		 * by nothing else — the case workspace and the sample-data surfaces read
		 * the tenant, because neither is standing at a device.
		 */
		restoreScope?: RestoreScope;
		deviceCasePatch?: DeviceCaseDatabase;
		/**
		 * Read as a search does: the Project's open cases, each row saying
		 * whether the searching worker's restore holds it. Never with
		 * `restoreScope`; the Results of a search show no restore note,
		 * because HQ's search is not a restore.
		 */
		searchPopulation?: SearchPopulation;
	},
	retainSearchResult?: {
		projectedSearchColumns?: ReadonlySet<string>;
		preparePage?: (sorted: ReadonlySet<string>) => Promise<{
			projectSort: ProjectSearchSort;
			projectRows: (
				rows: readonly CaseRowWithCalculated[],
			) => CaseRowWithCalculated[];
		}>;
		keepInstance?: (
			instance: SearchResultInstance,
			offeredPrimaryIds: readonly string[] | undefined,
		) => string | undefined | Promise<string | undefined>;
		keepDetail?: (
			offeredPrimaryIds: readonly string[],
			rows: readonly CaseRowWithCalculated[],
			resultInstanceReceipt: string | undefined,
		) => Promise<string>;
	},
): Promise<LoadCasesResult> {
	const composedQuery = runningCasePredicate(args);
	const page = normalizeCaseListPage(args.page);
	if (args.androidMatches !== undefined) {
		if (!store.queryAndroidCalloutMatches)
			throw new Error("This case store has no Android companion reader.");
		const matched = await store.queryAndroidCalloutMatches(
			{
				...runningCaseSelectionQuery(args),
				calculated: runtimeCalculatedColumns(
					args.caseListConfig,
					args.order?.locale,
					args.searchPopulation?.request ? "completed-search" : "record",
					args,
					args.order,
				),
				related: runtimeRelatedReads(
					args.caseListConfig,
					args.caseType,
					args.order?.plan,
				),
				limit: page?.limit,
				offset: page?.offset,
			},
			args.androidMatches.recordKey,
			args.androidMatches.values,
		);
		if (matched.totalCount === 0)
			return {
				kind: "empty",
				constraintSource: composedQuery.constraintSource,
			};
		return {
			kind: "rows",
			rows: matched.rows,
			totalCount: matched.totalCount,
			...(page && { pageSize: page.limit, pageOffset: matched.offset }),
			constraintSource: composedQuery.constraintSource,
		};
	}
	// Grouping is a property of a BOUNDED running-list read. An unpaged
	// caller (the form auto-selection candidate read) wants the complete
	// candidate set and has no list to draw, so it stays on the flat path
	// even when the module's tile is grouped.
	const grouping =
		page === undefined || args.tileGrouping === "flat"
			? undefined
			: args.caseListConfig?.tile?.grouping;
	// ⚠️ This is an EARLY EXIT, not a stage. Everything below it — the count,
	// the stale-page reclamp, the empty-state cause — belongs to the flat path
	// only, and `readGroupedCases` repeats whatever it needs. Two things have
	// already been added below and silently skipped the grouped path (the
	// restore scope itself, and the count behind its reveal), and the failure
	// mode is the bad kind: the grouped list looks right and quietly disagrees
	// with the ungrouped list beside it.
	//
	// Two of the three shared answers are now single-sourced: `caseReadCore`
	// for what the readers ASK the store, `emptyCaseResult` for what they say
	// when the answer is nothing. What remains genuinely differs — the flat
	// path counts before it queries and repairs a stale page by recounting,
	// the grouped path gets its totals from the page's own statement and needs
	// no recount — so adding to the tail below still means asking whether the
	// grouped reader needs it, and it will not be told by the compiler.
	if (args.searchPopulation?.request) {
		if (!store.querySearchResults)
			throw new Error("This case store has no completed-search reader.");
		const sort = args.datumOrder
			? []
			: buildCaseStoreSortKeys(args.order, args.caseType, {
					resultSearchAnswers: args.resultSearchAnswers,
					projectedSearchColumns: retainSearchResult?.projectedSearchColumns,
				});
		const query = {
			...caseReadCore(
				args,
				composedQuery.predicate,
				composedQuery.datumNodeTest,
			),
			...(args.datumOrder
				? { datumOrder: true as const }
				: {
						sort,
						calculated: runtimeCalculatedColumns(
							args.caseListConfig,
							args.order?.locale,
							"completed-search",
							{
								resultSearchAnswers: args.resultSearchAnswers,
								projectedSearchColumns:
									retainSearchResult?.projectedSearchColumns,
							},
							args.order,
						),
						related: runtimeRelatedReads(
							args.caseListConfig,
							args.caseType,
							args.order?.plan,
						),
					}),
			offset: page?.offset,
			limit:
				page?.limit ??
				(args.automaticMaximum === undefined
					? undefined
					: args.automaticMaximum + 1),
		};
		const groupBy = grouping && {
			indexIdentifier: grouping.identifier,
			indexGroupKey: grouping.key,
			indexTest: grouping.test,
			indexPredicates: grouping.predicates,
			...(args.searchResultStorage === "xml" && {
				unindexedSearchResults: true as const,
			}),
		};
		// An automatic selection reads the datum without opening the list.
		// A displayed Android list loads its fields even when none supplies
		// the order, over exactly the IDs the store found eligible.
		const projection =
			!args.datumOrder && retainSearchResult?.preparePage
				? await retainSearchResult.preparePage(sortedResultColumns(sort))
				: undefined;
		// A projection gets the response directly from the query. Request
		// receipt data only for a later screen that needs to reopen it.
		const capture = retainSearchResult?.keepInstance
			? retainSearchResult.keepDetail
				? ("instance-and-offered-primary-ids" as const)
				: true
			: retainSearchResult?.keepDetail
				? ("offered-primary-ids" as const)
				: undefined;
		const found = projection
			? await store.querySearchResults(
					query,
					groupBy,
					capture,
					projection.projectSort,
				)
			: capture === undefined
				? await store.querySearchResults(query, groupBy)
				: await store.querySearchResults(query, groupBy, capture);
		const rows = projection ? projection.projectRows(found.rows) : found.rows;
		let resultReceipt: string | undefined;
		let resultDetailReceipt: string | undefined;
		if (retainSearchResult?.keepInstance) {
			if (found.instance === undefined)
				throw new Error("The bounded search did not capture its response.");
			resultReceipt = await retainSearchResult.keepInstance(
				found.instance,
				found.offeredPrimaryIds,
			);
		}
		if (retainSearchResult?.keepDetail) {
			if (found.offeredPrimaryIds === undefined)
				throw new Error(
					"The bounded search did not identify its offered cases.",
				);
			if (found.offeredPrimaryIds.length > 0)
				resultDetailReceipt = await retainSearchResult.keepDetail(
					found.offeredPrimaryIds,
					rows,
					resultReceipt,
				);
		}
		const common = {
			constraintSource: composedQuery.constraintSource,
			searchMatchCount: found.primaryCount,
			...((resultReceipt ?? resultDetailReceipt) !== undefined && {
				resultReceipt: resultReceipt ?? resultDetailReceipt,
			}),
			...(resultDetailReceipt !== undefined && { resultDetailReceipt }),
		};
		if (!rows.length) {
			// The empty state may explain what clearing a worker's answers
			// would reveal. This second query can require a different cutoff
			// or matcher. Its uncertainty does not invalidate the actual read.
			let authoredMatchingCount: number | undefined;
			if (composedQuery.constraintSource === "worker-search") {
				try {
					authoredMatchingCount = await countAuthoredCasePopulation(
						store,
						args,
					);
				} catch (error) {
					if (!(error instanceof CaseSearchUnavailableError)) throw error;
				}
			}
			return {
				kind: "empty",
				...common,
				...(authoredMatchingCount !== undefined && { authoredMatchingCount }),
			};
		}
		return {
			kind: "rows",
			...common,
			rows,
			totalCount: found.totalRows,
			...(page &&
				(found.grouped
					? {
							grouped: {
								groups: found.grouped.groups,
								listOrder: found.grouped.listOrder,
								pageOffset: found.offset,
								pageSize: page.limit,
								totalGroupCount: found.grouped.totalGroups,
							},
						}
					: { pageOffset: found.offset, pageSize: page.limit })),
		};
	}
	if (grouping !== undefined && page !== undefined) {
		return readGroupedCases(store, args, composedQuery, page, grouping);
	}
	const countArgs = caseReadCore(
		args,
		composedQuery.predicate,
		composedQuery.datumNodeTest,
	);
	if (args.automaticMaximum !== undefined) {
		if (!store.queryAutomaticSelection || page !== undefined)
			throw new Error(
				"Automatic selection requires an unpaged device selection read.",
			);
		const { rows, totalCount } = await store.queryAutomaticSelection(
			countArgs,
			args.automaticMaximum,
			...(args.boundedFlatClose ? [true as const] : []),
		);
		if (totalCount === 0)
			return emptyCaseResult(store, args, composedQuery, undefined, 0);
		return {
			kind: "rows",
			rows,
			totalCount,
			constraintSource: composedQuery.constraintSource,
		};
	}
	// The reveal belongs to a bounded running list. The empty exits follow
	// the same rule through `emptyCaseResult`.
	const outsideRestoreCount = (restricted: number) =>
		page === undefined
			? undefined
			: casesOutsideRestore(store, args, composedQuery, restricted);
	let totalCount =
		page === undefined ? undefined : await store.count(countArgs);
	if (page !== undefined && totalCount === 0) {
		return emptyCaseResult(store, args, composedQuery, page, 0);
	}
	let pageOffset =
		page === undefined || totalCount === undefined
			? (page?.offset ?? 0)
			: Math.min(
					page.offset,
					Math.floor((totalCount - 1) / page.limit) * page.limit,
				);
	// Rechecking selected device IDs needs only the datum. A second draw of
	// a sort key could even fail on a case the worker just picked. A named
	// registration in Search still draws its row, as does any paged list.
	const checkingChoice =
		page === undefined && args.caseIds !== undefined && !args.searchPopulation;
	const queryAtOffset = (offset: number) => {
		if (checkingChoice && !args.datumOrder) return store.query(countArgs);
		return store.query({
			...countArgs,
			...(args.datumOrder
				? { datumOrder: true as const }
				: {
						sort: buildCaseStoreSortKeys(args.order, args.caseType),
						calculated: runtimeCalculatedColumns(
							args.caseListConfig,
							args.order?.locale,
							"record",
							undefined,
							args.order,
						),
						related: runtimeRelatedReads(
							args.caseListConfig,
							args.caseType,
							args.order?.plan,
						),
					}),
			limit: page?.limit,
			offset: page === undefined ? undefined : offset,
		});
	};
	let rows = await queryAtOffset(pageOffset);

	// COUNT and SELECT are intentionally separate, so a delete can remove the
	// last row from the counted page between them. Recount and reclamp exactly
	// once before calling the population empty: this repairs the common stale
	// final-page race while preserving the caller's normalized limit and cannot
	// spin under a continuously mutating dataset.
	if (
		page !== undefined &&
		totalCount !== undefined &&
		totalCount > 0 &&
		rows.length === 0
	) {
		totalCount = await store.count(countArgs);
		if (totalCount > 0) {
			pageOffset = Math.min(
				page.offset,
				Math.floor((totalCount - 1) / page.limit) * page.limit,
			);
			rows = await queryAtOffset(pageOffset);
		}
	}
	if (rows.length === 0) {
		return emptyCaseResult(store, args, composedQuery, page, totalCount ?? 0);
	}
	const outside = await outsideRestoreCount(totalCount ?? rows.length);
	return {
		kind: "rows",
		rows,
		constraintSource: composedQuery.constraintSource,
		...(page !== undefined && {
			totalCount: totalCount ?? rows.length,
			pageOffset,
			pageSize: page.limit,
		}),
		...(outside !== undefined && { outsideRestoreCount: outside }),
	};
}

/**
 * How many cases the SAME authored query matches across the tenant that this
 * worker's device would not hold.
 *
 * One extra count, run only when a restore is bound and only for a paged
 * (running-list) read, so the authoring-only note beside Results can say what
 * it is leaving out instead of letting an author conclude their data vanished.
 *
 * Shared by the flat and the grouped readers rather than living inside one of
 * them: they already answer the same question two ways, and a reveal that
 * appeared on ungrouped lists only would be a worse lie than no reveal at all.
 */
async function casesOutsideRestore(
	store: Pick<CaseStore, "query" | "count" | "queryGrouped">,
	args: Parameters<typeof readCases>[1],
	composedQuery: ComposedCaseQuery,
	restricted: number,
): Promise<number | undefined> {
	if (args.restoreScope === undefined) return undefined;
	// The one read in this file that deliberately LIFTS the restriction: the
	// note's whole job is to say how much the restore left out, which only a
	// tenant-wide count of the same query can answer. Destructured rather
	// than omitted so the deviation is a statement instead of a gap.
	const {
		restoreScope: _wholeTenant,
		deviceCasePatch: _localChanges,
		...tenantWide
	} = caseReadCore(args, composedQuery.predicate, composedQuery.datumNodeTest);
	const everything = await store.count(tenantWide);
	const outside = everything - restricted;
	return outside > 0 ? outside : undefined;
}

/**
 * The grouped twin of `readCases`' bounded path: one `store.queryGrouped`
 * whose window counts GROUPS, so a page holds whole groups and however many
 * cases those groups happen to carry. That row-unboundedness is the
 * platform's own behaviour
 * (`formplayer/.../beans/menus/EntityListResponse::getEntitiesForCurrentPage`
 * pages on group boundaries), so the preview reproduces it rather than
 * re-clamping to a row budget no device applies.
 *
 * `rows` still carries the flat page in clustered order, so every consumer
 * that reads rows — selection, the persistent tile, the empty-state copy —
 * keeps working unchanged; `grouped` adds the clustering the tile renderer
 * draws from and the page's own list order, which the list filter's cards are
 * made from.
 *
 * The reclamp mirrors `readCases`' stale-final-page repair, once and only
 * once, but needs no recount: `totalGroups` comes from the same statement as
 * the page, so the pager's denominator and the page can never disagree.
 */
async function readGroupedCases(
	store: Pick<CaseStore, "query" | "count" | "queryGrouped">,
	args: Parameters<typeof readCases>[1],
	composedQuery: ComposedCaseQuery,
	page: { readonly offset: number; readonly limit: number },
	grouping: CaseTileGrouping,
): Promise<LoadCasesResult> {
	const queryAtOffset = (groupOffset: number) =>
		store.queryGrouped({
			...caseReadCore(
				args,
				composedQuery.predicate,
				composedQuery.datumNodeTest,
			),
			sort: buildCaseStoreSortKeys(args.order, args.caseType),
			calculated: runtimeCalculatedColumns(
				args.caseListConfig,
				args.order?.locale,
				"record",
				undefined,
				args.order,
			),
			related: runtimeRelatedReads(
				args.caseListConfig,
				args.caseType,
				args.order?.plan,
			),
			indexIdentifier: grouping.identifier,
			...(grouping.key !== undefined && { indexGroupKey: grouping.key }),
			...(grouping.test !== undefined && { indexTest: grouping.test }),
			...(grouping.predicates !== undefined && {
				indexPredicates: grouping.predicates,
			}),
			groupOffset,
			groupLimit: page.limit,
		});

	let pageOffset = page.offset;
	let result = await queryAtOffset(pageOffset);
	if (result.groups.length === 0 && result.totalGroups > 0) {
		const clamped =
			Math.floor((result.totalGroups - 1) / page.limit) * page.limit;
		if (clamped !== pageOffset) {
			pageOffset = clamped;
			result = await queryAtOffset(pageOffset);
		}
	}
	if (result.groups.length === 0) {
		return emptyCaseResult(store, args, composedQuery, page, 0);
	}
	// Cases, not groups: the note counts what the worker cannot open, and a
	// group is a drawing rather than a thing they hold.
	const outside = await casesOutsideRestore(
		store,
		args,
		composedQuery,
		result.totalRows,
	);
	return {
		kind: "rows",
		rows: result.groups.flatMap((group) => group.rows),
		totalCount: result.totalRows,
		grouped: {
			groups: result.groups,
			listOrder: result.listOrder,
			pageOffset,
			pageSize: page.limit,
			totalGroupCount: result.totalGroups,
		},
		constraintSource: composedQuery.constraintSource,
		...(outside !== undefined && { outsideRestoreCount: outside }),
	};
}

/** A crafted Server Action payload must not turn a bounded Results read back
 * into an unbounded scan. Fifty is the normal UI page; one hundred leaves room
 * for future denser layouts without making the client the resource authority. */
const CASE_LIST_PAGE_LIMIT_CEILING = 100;

export function normalizeCaseListPage(
	page: { readonly offset: number; readonly limit: number } | undefined,
): { readonly offset: number; readonly limit: number } | undefined {
	if (page === undefined) return undefined;
	const limit = Number.isFinite(page.limit)
		? Math.min(
				CASE_LIST_PAGE_LIMIT_CEILING,
				Math.max(1, Math.floor(page.limit)),
			)
		: 1;
	const offset = Number.isFinite(page.offset)
		? Math.max(0, Math.floor(page.offset))
		: 0;
	return { offset, limit };
}

/** Count the population that authored availability alone permits. This is the
 * causal boundary for an empty worker Search: if this is already zero, telling
 * the worker to clear Search is false because no Search answer can reveal a
 * row until the authored rule changes. */
async function countAuthoredCasePopulation(
	store: Pick<CaseStore, "query" | "count" | "queryGrouped">,
	args: {
		readonly appId: string;
		readonly caseType: string;
		readonly reading: CaseQueryReading;
		readonly caseTypeSchemas?: ReadonlyMap<string, CaseType>;
		readonly caseListConfig?: CaseListConfig;
		readonly parentCase?: ParentCaseSelection;
		readonly bindings?: TermBindings;
		readonly lookupTableSchemas?: LookupTableSchemas;
		readonly authoredExcludedOwnerIds?: readonly string[];
		readonly listOwnerClause?: boolean;
		readonly restoreScope?: RestoreScope;
		readonly searchPopulation?: SearchPopulation;
		readonly searchCsql?: SearchCsqlQuery;
	},
): Promise<number> {
	const authoredQuery = composeQueryPredicate({
		...args,
		inputValues: undefined,
		excludedOwnerIds: args.authoredExcludedOwnerIds,
		searchCsql:
			args.searchCsql === undefined
				? undefined
				: {
						query: args.searchCsql.authored ?? { kind: "match-all" },
						authored: args.searchCsql.authored,
						readsAnswers: false,
						unfoldedDeviceRead: false,
					},
	});
	return store.count({
		...caseReadCore(args, authoredQuery.predicate, authoredQuery.datumNodeTest),
		...(args.searchPopulation?.request && {
			searchPopulation: {
				...args.searchPopulation,
				request: {
					...args.searchPopulation.request,
					parameters: args.searchPopulation.request.parameters?.filter(
						(parameter) => !parameter.readsAnswers,
					),
				},
			},
		}),
		// The same restore the caller's own count used. This number answers
		// "would clearing Search reveal a case?", and a device that cannot
		// hold the case would not reveal it either.
		restoreScope: args.restoreScope,
	});
}

/**
 * Compose the predicate that flows to `store.query(...)` from the
 * always-on `caseListConfig.filter` slot, per-input runtime contributions, and
 * the optional excluded-owner set. The sources collapse into one predicate so
 * the case-store sees a single WHERE clause regardless of how many surfaces
 * contributed.
 *
 * Short-circuit policy:
 *
 *   - No config and no excluded owners — the raw-row read path; return
 *     `undefined` and the case-store falls through to the unfiltered scan.
 *   - `caseListConfig.searchInputs.length === 0` OR `inputValues`
 *     absent — no prompt contribution. The base filter and owner exclusion
 *     still apply.
 *   - Multiple populated sources — AND every effective predicate together.
 *
 * Either way the result runs through `effectiveFilterForEmission`, so a
 * `match-all` — top-level OR nested inside an authored `and` — folds to
 * `undefined` (the case-store falls through to the unfiltered scan)
 * rather than pushing a redundant `TRUE` operand into the SQL. This is
 * the same "match-all ≡ no filter" decision the wire emitters apply, so
 * preview and export agree on the effective filter.
 */
interface ComposedCaseQuery {
	readonly predicate: Expression | undefined;
	readonly datumNodeTest?: Expression;
	readonly constraintSource: CaseQueryConstraintSource;
}

function composeQueryPredicate({
	caseListConfig,
	inputValues,
	bindings,
	caseType,
	caseTypeSchemas,
	excludedOwnerIds,
	authoredExcludedOwnerIds = excludedOwnerIds,
	parentCase,
	searchCsql,
	parameters,
	unsentPrompts = [],
	listOwnerClause = false,
}: {
	caseListConfig?: CaseListConfig;
	inputValues?: SearchInputValues;
	bindings?: TermBindings;
	caseType: string;
	caseTypeSchemas?: ReadonlyMap<string, CaseType>;
	excludedOwnerIds?: readonly string[];
	authoredExcludedOwnerIds?: readonly string[];
	parentCase?: ParentCaseSelection;
	searchCsql?: SearchCsqlQuery;
	parameters?: readonly import("@/lib/case-store/searchRequest").CaseSearchParameter[];
	unsentPrompts?: readonly string[];
	listOwnerClause?: boolean;
}): ComposedCaseQuery {
	const clauses: Expression[] = [];
	let datumNodeTest: Expression | undefined;
	let hasAuthoredConstraint = parameters?.some((p) => !p.readsAnswers) ?? false;
	let hasWorkerConstraint = parameters?.some((p) => p.readsAnswers) ?? false;
	/* A field the request matches by its own key, or whose prompt a default
	 * search left out of it, adds no clause of its own here. */
	const sentKeys = new Set(parameters?.map(({ key }) => key));
	const unsentNames = new Set(unsentPrompts);
	if (parentCase !== undefined) {
		hasAuthoredConstraint = true;
	}
	const knownInputUuids = new Set(
		caseListConfig?.searchInputs.map((input) => input.uuid) ?? [],
	);
	const emptyExpressionInputValues =
		caseListConfig === undefined
			? undefined
			: withSearchInputExpressionValues(caseListConfig.searchInputs, new Map());
	const expressionInputValues =
		caseListConfig !== undefined && inputValues !== undefined
			? withSearchInputExpressionValues(
					caseListConfig.searchInputs,
					inputValues,
				)
			: emptyExpressionInputValues;
	if (searchCsql !== undefined) {
		/* A search: its `_xpath_query` rows arrive folded, standing for the
		 * filter and the advanced inputs' predicates, so no runtime leaf and no
		 * input binding reaches them here. */
		const query = effectiveFilterForEmission(searchCsql.query);
		if (query !== undefined) clauses.push(query);
		hasAuthoredConstraint ||=
			effectiveFilterForEmission(searchCsql.authored) !== undefined;
		hasWorkerConstraint ||=
			searchCsql.readsAnswers &&
			(bindings?.presentSearchInputs === undefined
				? [...(expressionInputValues?.values() ?? [])].some(
						(value) => value !== "",
					)
				: bindings.presentSearchInputs.size > 0);
	} else {
		const authoredFilter =
			caseListConfig?.filter !== undefined &&
			expressionInputValues !== undefined
				? bindSearchInputValuesInPredicate(
						caseListConfig.filter,
						expressionInputValues,
						knownInputUuids,
						caseListConfig.searchInputs,
					)
				: caseListConfig?.filter;
		const baseFilter = effectiveFilterForEmission(authoredFilter, "case-datum");
		if (baseFilter !== undefined) {
			if (needsCaseDatumNodeTest(baseFilter)) datumNodeTest = baseFilter;
			else clauses.push(baseFilter);
			const filterWithoutWorkerValues =
				caseListConfig?.filter !== undefined &&
				emptyExpressionInputValues !== undefined
					? bindSearchInputValuesInPredicate(
							caseListConfig.filter,
							emptyExpressionInputValues,
							knownInputUuids,
							caseListConfig.searchInputs,
						)
					: caseListConfig?.filter;
			const baseFilterWithoutWorkerValues = effectiveFilterForEmission(
				filterWithoutWorkerValues,
				"case-datum",
			);
			// Expression ASTs are canonical JSON-shaped values. A changed effective
			// filter means submitted prompt values added narrowing the worker can
			// remove; the empty-bound remainder is the always-authored contribution.
			hasWorkerConstraint ||=
				JSON.stringify(baseFilter) !==
				JSON.stringify(baseFilterWithoutWorkerValues);
			hasAuthoredConstraint ||= baseFilterWithoutWorkerValues !== undefined;
		}
	}

	/* A simple input's answer is the literal it is, so its clause is the same
	 * whether or not the search's rows were folded; an advanced input's
	 * predicate is one of those rows when they were. */
	const answeredInputs =
		caseListConfig === undefined
			? []
			: searchCsql === undefined
				? caseListConfig.searchInputs
				: caseListConfig.searchInputs.filter(
						(input) => input.kind !== "advanced",
					);
	if (inputValues !== undefined && answeredInputs.length > 0) {
		const runtimeFilter = effectiveFilterForEmission(
			composeRuntimeFilter(
				answeredInputs.filter(
					(input) =>
						!sentKeys.has(searchInputRequestKey(input)) &&
						!unsentNames.has(input.name),
				),
				inputValues,
				caseType,
				caseTypeSchemas,
				bindings?.presentSearchInputs,
			),
		);
		if (runtimeFilter !== undefined) {
			clauses.push(runtimeFilter);
			hasWorkerConstraint = true;
		}
	}

	const normalizeOwnerIds = (ownerIds: readonly string[] | undefined) => [
		...new Set(
			(ownerIds ?? []).map((ownerId) => ownerId.trim()).filter(Boolean),
		),
	];
	const ownerIds = normalizeOwnerIds(excludedOwnerIds);
	const authoredOwnerIds = normalizeOwnerIds(authoredExcludedOwnerIds);
	let ownerPredicate: Expression | undefined;
	if (ownerIds.length > 0) {
		hasAuthoredConstraint ||= authoredOwnerIds.length > 0;
		hasWorkerConstraint ||=
			JSON.stringify(ownerIds) !== JSON.stringify(authoredOwnerIds);
		ownerPredicate = datumOwnerPredicate(caseType, ownerIds);
	}
	if (datumNodeTest !== undefined && listOwnerClause) {
		// HQ puts its owner test after the authored expression in the same
		// bracket. Even when the owner check allows everyone, `and` coerces
		// the first operand to truth instead of testing it as a position.
		datumNodeTest = joinDatumOwnerPredicate(datumNodeTest, ownerPredicate);
	} else if (ownerPredicate !== undefined) {
		clauses.push(ownerPredicate);
	}
	// A worker value can also REMOVE an authored/default owner exclusion. That
	// loosening cannot itself cause an empty result, but it is still worker-
	// dependent provenance and must not be presented as a fixed availability
	// rule when the authored-only probe explains the population differently.
	if (
		ownerIds.length === 0 &&
		JSON.stringify(ownerIds) !== JSON.stringify(authoredOwnerIds)
	) {
		hasWorkerConstraint = true;
		hasAuthoredConstraint ||= authoredOwnerIds.length > 0;
	}

	const predicate =
		clauses.length === 0
			? undefined
			: clauses.length === 1
				? clauses[0]
				: effectiveFilterForEmission({
						kind: "and",
						clauses: clauses as [Expression, ...Expression[]],
					});
	return {
		predicate,
		datumNodeTest,
		constraintSource: hasWorkerConstraint
			? "worker-search"
			: hasAuthoredConstraint
				? "authored-rules"
				: "unconstrained",
	};
}

/**
 * Default row-sample limit for the Filters-section live preview.
 * The filter preview is "what passes the filter, plus how many" —
 * the count surfaces totality, the row sample only needs to be
 * enough to show shape (column-rendering, sort order). Pinning to
 * 10 mirrors common "top results" UX conventions and keeps the
 * preview's payload bounded even for huge case populations.
 */
export const FILTER_PREVIEW_DEFAULT_LIMIT = 10;

/**
 * Read Filters-section authoring-surface live-preview rows + the
 * full matching count. Threads calc-arm columns into `store.query`
 * for the row sample (so calculated columns evaluate inline at the
 * SQL layer) and pairs with `store.count` for the totality figure
 * — both compile the same predicate through the same stack so the
 * count + row-list pair is internally consistent.
 *
 * The two SELECTs run sequentially (no transaction needed for an
 * authoring-time preview): rows first (cheap, limited) then count
 * second. Concurrent inserts between the two reads can shift the
 * count vs the visible row sample by ±1 row; the preview is
 * tolerant of small drift because it's an authoring hint, not a
 * transactional read.
 *
 * Single `rows` arm covers both the populated and empty success
 * paths — `rows.length === 0` + `totalCount` from the count query
 * is honest under the rare race where a matching row is deleted
 * between the row read and the count read. The renderer formats
 * the empty-rows case from the same arm. A separate `empty` arm
 * would have to hardcode `totalCount: 0`, fighting the racy count.
 *
 * `caseTypeSchemas` flows in pre-built so both the row read and
 * the count read share one value — the predicate compilation is
 * guaranteed to resolve property data types identically across the
 * pair. The Server Action at `./caseDataBinding.ts` runs the
 * `BlueprintDoc → ReadonlyMap` conversion once at the request edge
 * via `buildCaseTypeMap`.
 *
 * Missing case types and unsynced schemas are mapped to dedicated
 * result arms at the Server Action boundary.
 */
export async function readFilterPreview(
	store: CaseStore,
	args: {
		appId: string;
		caseType: string;
		/** What the previewed list stands for: `caseQueryReadingFor` of its
		 *  module. */
		reading: CaseQueryReading;
		caseTypeSchemas: ReadonlyMap<string, CaseType>;
		caseListConfig: CaseListConfig;
		bindings?: TermBindings;
		lookupTableSchemas?: LookupTableSchemas;
		excludedOwnerIds?: readonly string[];
		listOwnerClause?: boolean;
		limit?: number;
		/** The list's order, so the sample is the list's first rows. */
		order?: CaseStoreOrder;
	},
): Promise<LoadFilterPreviewResult> {
	const limit = args.limit ?? FILTER_PREVIEW_DEFAULT_LIMIT;

	// The filter-section preview is a "results that pass the filter"
	// view, so the predicate is the load-bearing arg. Normalize ONCE
	// (the shared "no effective filter" decision: a `match-all`-reducing
	// filter falls through to the unfiltered scan) and reuse it for both
	// the row sample and the count, so the two SELECTs are guaranteed to
	// compile the identical WHERE clause.
	const { predicate, datumNodeTest } = composeQueryPredicate(args);

	// Row sample. Calculated columns are projected by the case store so
	// callers receive the same row shape as the running case list.
	const rows = await store.query({
		...caseReadCore(args, predicate, datumNodeTest),
		calculated: runtimeCalculatedColumns(
			args.caseListConfig,
			args.order?.locale,
			"record",
			undefined,
			args.order,
		),
		related: runtimeRelatedReads(args.caseListConfig, args.caseType),
		sort: buildCaseStoreSortKeys(args.order, args.caseType),
		limit,
	});

	// Count of all matching rows, through the same `compilePredicate`
	// stack with the same predicate.
	const totalCount = await store.count(
		caseReadCore(args, predicate, datumNodeTest),
	);

	return { kind: "rows", rows, totalCount };
}

/** A read's order: the list's order plan, the case type's catalog, and the
 *  worker-language text its sort keys read. */
export interface CaseStoreOrder {
	readonly plan: CaseListOrderPlan;
	readonly inlineSearch?: boolean;
	/** This platform loads the list with Core's AsyncEntity. */
	readonly loading?: CaseListLoading;
	/** Web Apps leaves these independent values to the comparison or filter. */
	readonly deferSortWaits?: true;
	/** Android evaluates independent sort values once per list load. */
	readonly drawLoad?: string;
	readonly caseProperties: readonly CaseProperty[];
	/** Every case type's effective catalog, where a column read through a
	 *  relation finds the type its walk reaches and that type's options. */
	readonly caseTypes: readonly CaseType[];
	readonly locale: CaseListOrderLocale;
	/** The worker's picks in the list's Sort by
	 *  (`lib/preview/caseListSortMenu.ts`); absent or empty keeps the list's
	 *  own order. */
	readonly choice?: CaseListSortChoice;
}

type SearchSortFields = {
	resultSearchAnswers?: ReadonlyMap<Uuid, string | null>;
	projectedSearchColumns?: ReadonlySet<string>;
};

/**
 * The case-store `SortKey[]` of a read: each of the plan's rules in `order`,
 * fields and carriers together, then the case id for paging. A rule is one
 * key, but a rule over a multi select's labels is two (its labels, then the
 * raw value). With no plan the read sorts by the case id alone.
 *
 * Where the worker picked a field in the list's Sort by, the picks come
 * first, newest first, each the field alone as the plan states it
 * (`caseListOrder.ts::caseListPickedOrders`), then the plan's rules only
 * where the choice keeps them for ties, then the case id. A pick the plan no
 * longer holds orders nothing.
 *
 * Each key's value is the field's sort key as the plan states it
 * (`lib/domain/caseListOrder.ts`), built from the compiler's own arms:
 *
 *   - `property`: the raw value.
 *   - `calculated`: the column's expression, read under the columns'
 *     reading, as every key is (`QueryArgs.reading`).
 *   - `option-label`: a single select's label in the worker's language
 *     (`switch`, the raw value where no option matches, first match winning
 *     as the device's nested `if` does); a multi select's known labels in
 *     catalog order, each followed by a space, then the raw value.
 *   - `mapping-position`: the index of the first entry the value holds as
 *     one of its space-separated tokens, as text, `""` when none: the
 *     device's `selected()` (`lib/commcare/suite/case-list/sortKeys.ts::idMappingSortXpath`),
 *     over a multi select's tokens joined by one space.
 *   - `link-text`: the markdown the link shows, `""` for a blank value.
 *   - `interval-text`: the interval's shown text (`sql/compileIntervalText.ts`).
 */
function buildCaseStoreSortKeys(
	order: CaseStoreOrder | undefined,
	caseType: string,
	search?: SearchSortFields,
): CaseStoreSortKey[] {
	const stablePageTieBreaker: CaseStoreSortKey = {
		kind: "expression",
		expression: term(prop(caseType, "case_id")),
		comparator: "text",
		direction: "asc",
		blanks: "first",
	};
	if (order === undefined) return [stablePageTieBreaker];
	const unavailableIds = new Set<string>(
		!search
			? order.plan.fields.flatMap(({ column }) =>
					column.kind === "calculated" && column.inlineResultProperty
						? [column.uuid]
						: [],
				)
			: [],
	);
	const available = order.plan.fields.filter(
		({ column }) => !unavailableIds.has(column.uuid),
	);
	const rules = [
		...order.plan.calculations.map((calc) => ({
			rule: {
				order: calc.order,
				direction: calc.sort.direction,
				blanks: calc.blanks,
			},
			key: { kind: "independent-calculation", sort: calc.sort } as const,
			comparator: calc.comparator,
		})),
		...available.flatMap((field) =>
			field.rule === undefined || field.key === undefined
				? []
				: [{ rule: field.rule, key: field.key, comparator: field.comparator }],
		),
		...order.plan.carriers.map((carrier) => ({
			rule: carrier.rule,
			key: carrier.key,
			comparator: carrier.comparator,
		})),
	].sort((a, b) => a.rule.order - b.rule.order);
	// Android lets a worker pick any headed field. Without an authored
	// sort Core's EntitySorter.getCmp compares the field's displayed value,
	// so the key must use the same branch as the row before SQL pages it.
	const columns = new Map<string, Column>(
		available.map(({ column }) => [column.uuid, column]),
	);
	const sortKeys = (
		key: CaseListSortKey,
		comparator: CaseListComparator,
		rule: Pick<
			CaseListSingleFieldOrder,
			"direction" | "blanks" | "templateFallback"
		>,
	): CaseStoreSortKey[] => {
		const keys = sortKeysForRule(
			key,
			comparator,
			rule.direction,
			rule.blanks,
			caseType,
			columns,
			order,
			search,
		);
		return order.loading && !rule.templateFallback
			? keys.map((key) => ({ ...key, normalizeSort: true as const }))
			: keys;
	};
	const listOrder = rules.flatMap(({ rule, key, comparator }) =>
		sortKeys(key, comparator, rule),
	);
	const picked = caseListPickedOrders(
		order.plan,
		order.choice?.picks ?? [],
	).flatMap(({ column, order: alone }) =>
		unavailableIds.has(column)
			? []
			: sortKeys(alone.key, alone.comparator, alone),
	);
	if (picked.length === 0) return [...listOrder, stablePageTieBreaker];
	return [
		...picked,
		...(order.choice?.thenListOrder === true ? listOrder : []),
		stablePageTieBreaker,
	];
}

function sortKeysForRule(
	key: CaseListSortKey,
	comparator: CaseListComparator,
	direction: "asc" | "desc",
	blanks: "first" | "last",
	caseType: string,
	columns: ReadonlyMap<string, Column>,
	order: Pick<
		CaseStoreOrder,
		| "caseTypes"
		| "caseProperties"
		| "locale"
		| "drawLoad"
		| "deferSortWaits"
		| "inlineSearch"
	>,
	search?: SearchSortFields,
): CaseStoreSortKey[] {
	const source =
		"property" in key
			? key
			: "column" in key
				? columns.get(key.column)
				: undefined;
	const propertySource =
		source && source.kind !== "calculated" ? source : undefined;
	const displayOwner = propertySource?.showOwner
		? { showOwner: propertySource.showOwner }
		: {};
	const expressionKey = (
		expression: Expression,
		keyComparator: CaseListComparator = comparator,
	): Extract<CaseStoreSortKey, { kind: "expression" }> => ({
		kind: "expression",
		...displayOwner,
		expression,
		comparator: keyComparator,
		direction,
		blanks,
	});
	const textLiteral = (value: string) => term(literal(value));
	/** The type a walk reaches from the list's case; the list's own with none. */
	const reachedType = (via: ColumnVia | undefined) =>
		via === undefined
			? caseType
			: columnPropertyCaseType({ via }, caseType, order.caseTypes);
	/** A property read, through a column's walk where it has one. */
	const read = (property: string, via: ColumnVia | undefined): Term =>
		propertySource?.readFrom
			? { kind: "session-user", field: property, source: "worker-record" }
			: via === undefined
				? prop(caseType, property)
				: {
						kind: "prop",
						caseType,
						property,
						via: { kind: "ancestor", via },
						readReached: true,
					};
	/** Whether a read holds one choice among its tokens. A worker's record
	 *  is no case property reference, so it is tested as its read value. */
	const containsOption = (value: Term, option: string): Expression =>
		value.kind === "prop"
			? multiSelectAny(value, literal(option))
			: {
					kind: "multi-select-contains",
					property: term(value),
					values: [literal(option)],
					quantifier: "any",
				};
	const linkDisplayValue = (column: Extract<Column, { kind: "link" }>) => {
		const raw = read(column.field, column.via);
		return ifExpr(
			isBlank(raw),
			textLiteral(""),
			concat(textLiteral(`[${column.linkText}](`), term(raw), textLiteral(")")),
		);
	};
	if (key.kind === "independent-calculation") {
		const { expression, uuid } = key.sort;
		const draws = drawsPerCaseRowCheck(expression);
		const waits = mayDeferCaseCalculation(expression);
		if (!draws && !waits) return [expressionKey(expression)];
		return [
			{
				kind: "expression",
				expression,
				comparator,
				direction,
				blanks,
				orderCalculation: {
					uuid,
					...(draws && order.drawLoad && { load: order.drawLoad }),
					...(waits && order.deferSortWaits && { deferredWait: true as const }),
				},
			},
		];
	}
	if (key.kind === "distance-property") {
		return [
			{
				kind: "distance",
				valueId: caseSortDistanceValue(key.column),
				expression: term(read(key.property, key.via)),
				comparator,
				direction,
				blanks,
			},
		];
	}
	if (key.kind === "property") {
		return [expressionKey(term(read(key.property, key.via)))];
	}
	if (key.kind === "option-label") {
		const optionType = key.readFrom ? USERCASE_CASE_TYPE : reachedType(key.via);
		const property =
			!key.readFrom && key.via === undefined
				? caseDeclarationNamed(order.caseProperties, key.property)
				: optionType === undefined
					? undefined
					: casePropertyIn(order.caseTypes, optionType, key.property);
		const raw = term(read(key.property, key.via));
		const options = property?.options ?? [];
		if (property === undefined || options.length === 0) {
			return [expressionKey(raw, "text")];
		}
		if (property.data_type === "multi_select") {
			const tokens = options.flatMap((option, index) =>
				option.value !== "" && !/\s/.test(option.value)
					? [{ option, index }]
					: [],
			);
			const [first, ...rest] = tokens.map(({ option, index }) =>
				ifExpr(
					containsOption(read(key.property, key.via), option.value),
					textLiteral(
						`${order.locale.optionLabel(property, index, optionType)} `,
					),
					textLiteral(""),
				),
			);
			if (first === undefined) return [expressionKey(raw, "text")];
			return [
				expressionKey(concat(first, ...rest), "text"),
				expressionKey(raw, "text"),
			];
		}
		const [first, ...rest] = options.map((option, index) =>
			switchCase(
				literal(option.value),
				textLiteral(order.locale.optionLabel(property, index, optionType)),
			),
		);
		return [
			expressionKey(
				first === undefined ? raw : switchExpr(raw, [first, ...rest], raw),
				"text",
			),
		];
	}
	const stored = columns.get(key.column);
	if (stored === undefined) return [];
	const local =
		!search &&
		stored.kind === "calculated" &&
		searchResultCaseValue(stored, order.inlineSearch);
	const column = local ? { ...stored, expression: local } : stored;
	if (
		(key.kind === "calculated" || key.kind === "distance-calculated") &&
		search?.projectedSearchColumns?.has(column.uuid)
	)
		return [
			{
				kind: "projected-search",
				valueId:
					key.kind === "distance-calculated"
						? caseSortDistanceValue(column.uuid)
						: column.uuid,
				comparator,
				direction,
				blanks,
			},
		];
	if (key.kind === "distance-calculated") {
		const expression =
			column.kind === "calculated"
				? caseCalculation(column, order.locale)
				: column.kind === "link" && column.visibleInList !== false
					? linkDisplayValue(column)
					: term(read(column.field, column.via));
		return [
			{
				kind: "distance",
				valueId: caseSortDistanceValue(key.column),
				expression,
				comparator,
				direction,
				blanks,
			},
		];
	}
	if (key.kind === "calculated") {
		if (column.kind !== "calculated") return [];
		if (search && column.searchResultCalculation)
			return [
				{
					...expressionKey(
						caseCalculation(
							{
								...column,
								expression: column.searchResultCalculation.expression,
							},
							order.locale,
						),
					),
					resultColumnUuid: column.uuid,
					resultSearchAnswers: search.resultSearchAnswers,
				},
			];
		return [
			{
				...expressionKey(caseCalculation(column, order.locale), comparator),
				...(local &&
					column.searchResultCalculation && {
						localResultCalculation: true as const,
					}),
			},
		];
	}
	if (column.kind === "calculated") return [];
	const raw = read(column.field, column.via);
	if (key.kind === "display-text" && column.kind === "date")
		return [
			expressionKey(
				ifExpr(
					isBlank(raw),
					textLiteral(""),
					formatDate(dateCoerce(term(raw)), column.pattern),
				),
				"text",
			),
		];
	if (key.kind === "display-text" && column.kind === "worker-distance")
		return [
			{
				kind: "distance",
				...displayOwner,
				mode: "display",
				expression: term(raw),
				comparator: "text",
				direction,
				blanks,
			},
		];
	if (key.kind === "mapping-label" || key.kind === "mapping-position") {
		if (column.kind !== "id-mapping" && column.kind !== "image-map") return [];
		return [
			{
				kind: "case-mapping",
				...displayOwner,
				expression: term(raw),
				direction,
				blanks,
				...(key.kind === "mapping-label" &&
					column.kind === "id-mapping" &&
					column.behavior !== "first-match" && { allLabels: true as const }),
				rows: column.mapping.map((row, index) => {
					const result =
						key.kind === "mapping-label" && column.kind === "id-mapping"
							? order.locale.mappingLabel(column, index)
							: String(index);
					if (row.when) return { match: "condition", when: row.when, result };
					const entire =
						(key.kind === "mapping-label" &&
							column.kind === "id-mapping" &&
							column.behavior === "first-match") ||
						("match" in row && row.match === "exact");
					return {
						match: entire ? "exact" : "selected",
						value: entire ? (row.value ?? "") : javaTrim(row.value ?? ""),
						result,
					};
				}),
			},
		];
	}
	if (key.kind === "link-text") {
		return column.kind === "link"
			? [expressionKey(linkDisplayValue(column), "text")]
			: [];
	}
	if (
		column.kind !== "interval" &&
		column.kind !== "overdue-marker" &&
		column.kind !== "date-count"
	)
		return [];
	const divisorDays =
		column.kind === "interval"
			? TIME_SINCE_UNIT_DAYS[column.unit]
			: column.kind === "date-count"
				? DATE_COUNT_DAYS[column.period]
				: 1;
	return [
		{
			kind: "interval-text",
			...displayOwner,
			readFrom: column.readFrom,
			property: column.field,
			...(column.via !== undefined && {
				relation: { via: column.via },
			}),
			display:
				column.kind === "interval"
					? column.display
					: column.kind === "date-count"
						? "count"
						: "flag",
			thresholdDays:
				column.kind === "interval"
					? column.threshold * divisorDays
					: column.kind === "overdue-marker"
						? column.afterDays
						: 0,
			divisorDays,
			text:
				column.kind === "interval" ? order.locale.intervalText(column) : "*",
			direction,
			blanks,
		},
	];
}

/**
 * Read a single case row by id. Case ids are opaque text — any
 * string is a syntactically valid identity — so `missing` covers
 * exactly absent-id and cross-tenant (equivalent under the
 * case-store contract); the running-app view occasionally inherits
 * a stale link from a deleted case, and surfacing it as missing
 * keeps the upstream flow structural.
 *
 * The `row` arm also carries the case's ANCESTOR chain
 * (nearest-first: parent, grandparent, …), positionally, for the form
 * engine's per-type case map (`caseRowsToFormPreloads`). A form's
 * `#<ancestor_type>/<prop>` read over a device snapshot does not come
 * from it: it evaluates the wire's own casedb walk, under the index
 * the app links each type to its parent by
 * (`lib/commcare/caseTypeDepths.ts::caseTypeHopMap`). The walk is
 * data-driven — one `traverse` per hop off the live `parent_case_id`
 * links — so no blueprint needs threading: the caller supplies just
 * `ancestorDepth`, the form's reachable-chain depth
 * (`reachableCaseTypes(...).length - 1`), which is exactly how many
 * hops any ref on the form can address; which namespaces a form may
 * READ is the validator's `caseRefAcceptMap` concern, decided at
 * authoring time.
 *
 * The optional `caseListConfig` + `caseTypeSchemas` pair enriches only
 * the selected row with the same calculated-column projection Results
 * uses. It deliberately does NOT carry the list filter, search answers,
 * sort, or page window: a canonical Details URL addresses a case by
 * identity even when that case is outside (or excluded from) the current
 * Results page. Raw case-loading-form callers omit the pair and receive
 * the ordinary `calculated: {}` row shape.
 *
 * `case_id` is a reserved scalar column, so the identity predicate itself
 * needs no schema lookup. `limit: 1` is belt-and-suspenders; the PK
 * guarantees at-most-one match.
 */
export async function readCaseData(
	store: Pick<CaseStore, "query" | "traverse">,
	args: {
		appId: string;
		caseType: string;
		caseId: string;
		/** What the case's row stands for: a case chosen from a search's
		 *  Results is a results row, one on the worker's device a casedb row,
		 *  and the review dialog's tenant read follows its module
		 *  (`caseQueryReadingFor`). */
		reading: CaseQueryReading;
		ancestorDepth: number;
		/** Restrict this identity read to the selected nested-menu parents'
		 * direct non-extension case-index population. */
		parentCase?: ParentCaseSelection;
		caseListConfig?: CaseListConfig;
		locale?: CaseListOrderLocale;
		contextModuleUuid?: Uuid;
		pinned?: PinnedCaseDisplay;
		inlineSearch?: boolean;
		caseTypeSchemas?: ReadonlyMap<string, CaseType>;
		bindings?: TermBindings;
		lookupTableSchemas?: LookupTableSchemas;
		/** The review surface's View case dialog reads a HELD case by
		 * design; running-app callers leave this unset and inherit the
		 * hold (a held case reads as `missing`, like its list absence). */
		includeHeld?: boolean;
		/**
		 * Read as this worker's device would — a device can only open a case
		 * its restore holds, so a canonical Details URL for a case outside it
		 * reads as `missing` exactly as an off-device case does.
		 *
		 * The ancestor walk below inherits nothing and needs nothing: every
		 * parent and host of a live case is itself live (the closure's
		 * up-rule), so the chain cannot leave the restore.
		 */
		restoreScope?: RestoreScope;
		deviceCasePatch?: DeviceCaseDatabase;
		/** Read a case chosen from a search's Results as the search found it
		 *  (`readCases`' contract); its row says whether the worker holds it. */
		searchPopulation?: SearchPopulation;
		searchResultStorage?: QueryArgs["searchResultStorage"];
		detailResultSnapshot?: QueryArgs["detailResultSnapshot"];
		projectedSearchColumns?: ReadonlySet<string>;
	},
): Promise<LoadCaseDataResult> {
	// A pinned tile draws only the short detail. The expansion makes its
	// own read of the long detail, which can even belong to another menu.
	// Running a Details formula or tab condition early can stop the form.
	const { caseListConfig: config, pinned } = args;
	const line = pinned === "line" && caseContextLine(config?.contextAboveForm);
	// Core's Text.ensureCacheIsParsed wraps a field's expression in string().
	// The pinned line is already its whole template, so ask for that text
	// before a database date can become a JavaScript Date on either surface.
	const contextLine: Expression | undefined = line
		? { kind: "call", fn: "string", args: [line] }
		: undefined;
	const fields =
		pinned === "line"
			? undefined
			: pinned === "tile" && config
				? {
						...config,
						columns: tileResultsColumns(config.columns, config.tile).map(
							({ column }) => column,
						),
						detailTabs: undefined,
					}
				: config;
	const rows = await store.query({
		...caseReadCore(
			args,
			eq(prop(args.caseType, "case_id"), literal(args.caseId)),
			undefined,
			false,
		),
		parentCases: args.parentCase,
		...(args.detailResultSnapshot && {
			caseIds: [args.caseId],
			detailResultSnapshot: args.detailResultSnapshot,
		}),
		calculated: [
			...(runtimeCalculatedColumns(fields, args.locale, "detail", args) ?? []),
			...(args.contextModuleUuid && contextLine
				? [{ uuid: args.contextModuleUuid, expression: contextLine }]
				: []),
		],
		related: runtimeRelatedReads(fields, args.caseType),
		limit: 1,
		includeHeld: args.includeHeld,
	});
	const found = rows[0];
	if (found === undefined) return { kind: "missing" };
	if (args.reading.columns === "casedb" && found.deviceInvalidOpenedOn)
		return {
			kind: "data-refused",
			reason: { kind: "invalid-case-opened-date" },
		};
	return {
		kind: "row",
		row: found,
		ancestors: await walkAncestors(
			store,
			args.appId,
			found,
			args.ancestorDepth,
			args.deviceCasePatch,
		),
	};
}

/** The tab is relevant to the selected case. Its fields and order then read
 * each record on its own page, under the same worker and query population. */
export async function readDetailRecordsPage(
	store: Pick<CaseStore, "readDetailCaseRows" | "readDetailFixtureRows">,
	args: {
		readonly doc: BlueprintDoc;
		readonly module: Module;
		readonly language: LanguageTag;
		readonly selected: QueryArgs;
		readonly resultSnapshot?: import("@/lib/case-store/store").DetailSearchSnapshot;
		readonly row: CaseRowWithCalculated;
		readonly tabId: Uuid;
		readonly platform: PreviewDevice["platform"];
		readonly loadPlaces?: () => Promise<
			readonly import("@/lib/organization/footprint").LocationFixtureRow[]
		>;
		readonly offset: number;
		readonly limit: number;
	},
): Promise<import("./caseDataBindingTypes").DetailRecordPage | undefined> {
	const { doc, module, language, row, tabId, offset, limit } = args;
	const config = module.caseListConfig;
	if (!config) return;
	const columns = orderedColumns(config, "detail").filter(
		({ visibleInDetail }) => visibleInDetail !== false,
	);
	const span = availableDetailTabs(config, columns, row.calculated)?.find(
		({ tab }) => tab.uuid === tabId,
	);
	if (!span?.tab.rowSource) return;
	const source =
		span.tab.rowSource.kind === "children"
			? span.tab.rowSource
			: span.tab.rowSource.rows;
	if (
		source.kind !== "children" &&
		source.kind !== "cases" &&
		source.kind !== "locations" &&
		source.kind !== "table-rows"
	)
		return;
	const fields = columns.slice(span.start, span.end);
	// A records tab draws its own rows. Test its calculations against the
	// row that actually supplies the cell, never against the selected case.
	const rules = previewPlatformRules(args.platform);
	const selected: QueryArgs = {
		...args.selected,
		knownInputs: caseReadInputs(config),
		...(args.resultSnapshot &&
			rules.searchResultCalculations === "returned-records" &&
			moduleFormsReadSearch(module) &&
			config.searchInputs.length > 0 && {
				bindings: { ...args.selected.bindings, searchInputsNotLoaded: true },
			}),
	};
	const first = fields[0];
	const scope = first && detailColumnRowScope(doc, module, first);
	const caseType = scope?.kind === "case" ? scope.caseType : selected.caseType;
	if (!caseType) return;
	const locale = previewCaseListOrderLocale(doc, caseType, language);
	const catalog = [...(selected.caseTypeSchemas?.values() ?? [])];
	const properties = selected.caseTypeSchemas?.get(caseType)?.properties ?? [];
	const hidden = new Set(config.detailTile ? [] : span.tab.orderFields);
	const byId = new Map(fields.map((column) => [column.uuid, column]));
	const physical = detailTabOrderPriorities(span.tab, byId, module, doc);
	const implicit = fields.find(
		(column) => !hidden.has(column.uuid) && column.header !== "",
	);
	const ordering =
		!config.detailTile && physical.size
			? [...physical.keys()].flatMap((id) => {
					const field = byId.get(id);
					return field ? [field] : [];
				})
			: implicit
				? [implicit]
				: [];
	const sort = ordering.flatMap((column) => {
		const raw: CaseListSortKey =
			column.kind === "calculated"
				? { kind: "calculated", column: column.uuid }
				: {
						kind: "property",
						property: column.field,
						via: column.via,
						readFrom: column.readFrom,
						workerPropertyUuid: column.workerPropertyUuid,
						showOwner: column.showOwner,
					};
		const { restingKey, restingComparator } = caseColumnRestingKey(
			column,
			hidden.has(column.uuid),
			(field) => {
				const owner = columnPropertyCaseType(field, caseType, catalog);
				return owner === undefined
					? undefined
					: caseDeclarationNamed(
							selected.caseTypeSchemas?.get(owner)?.properties,
							field.field,
						);
			},
			true,
		);
		return sortKeysForRule(
			restingKey ?? raw,
			restingComparator,
			"asc",
			restingKey === undefined ? "first" : "last",
			caseType,
			byId,
			{ caseTypes: catalog, caseProperties: properties, locale },
		);
	});
	const detail = {
		...config,
		columns: fields.map((field) =>
			field.kind === "calculated" ? { ...field, rowField: undefined } : field,
		),
		detailTabs: undefined,
	};
	const calculated = runtimeCalculatedColumns(detail, locale, "detail") ?? [];
	const related = runtimeRelatedReads(detail, caseType) ?? [];
	const visibleWhenAny = (() => {
		if (rules.detailRecordRows !== "with-a-value") return;
		const formulas = new Map(calculated.map((read) => [read.uuid, read]));
		const properties = new Map(related.map((read) => [read.uuid, read]));
		return fields.flatMap((column): RelatedRead[] => {
			if (column.kind === "calculated") {
				const base = formulas.get(column.uuid);
				return base ? [{ uuid: base.uuid, expression: base.expression }] : [];
			}
			const id =
				column.kind === "worker-distance"
					? workerDistanceValueId(column.uuid)
					: column.uuid;
			const base = properties.get(id);
			return [
				base ?? { uuid: id, expression: term(prop(caseType, column.field)) },
			];
		});
	})();
	if (source.kind === "table-rows" || source.kind === "locations") {
		if (source.kind === "locations" && !args.loadPlaces)
			throw new Error("The worker’s place fixture is unavailable.");
		const rows = await store.readDetailFixtureRows({
			selected,
			resultSnapshot: args.resultSnapshot,
			caseId: row.case_id,
			source:
				source.kind === "table-rows"
					? source
					: {
							kind: "places",
							expression: source,
							rows: (await args.loadPlaces?.()) ?? [],
							levels: organizationLevelsOf(doc),
							properties: Object.keys(locationPropertiesOf(doc)),
						},
			offset,
			limit: limit + 1,
			calculated,
			visibleWhenAny,
			sort,
		});
		return {
			kind: "fixture",
			offset,
			rows: rows.slice(0, limit),
			hasMore: rows.length > limit,
		};
	}
	const rows = await store.readDetailCaseRows({
		selected,
		resultSnapshot: args.resultSnapshot,
		caseId: row.case_id,
		source,
		caseType,
		offset,
		limit: limit + 1,
		calculated,
		related,
		visibleWhenAny,
		sort,
	});
	return {
		kind: "cases",
		caseType,
		reading:
			source.kind === "cases"
				? source.source === "search-results"
					? "results"
					: "casedb"
				: selected.reading.columns === "results"
					? "results"
					: "casedb",
		offset,
		rows: rows.slice(0, limit),
		hasMore: rows.length > limit,
	};
}

/**
 * Read the complete casedb population the selected worker's device would
 * receive. `restoreScope` is mandatory: this helper is exclusively a running
 * app projection and must never degrade to the Project-wide authoring view.
 *
 * This does not partition through the active Blueprint catalog: a device
 * restore may retain rows of retired case types, and casedb contains the whole
 * restore. The tenant-bound store applies the SQL restore closure across all
 * types and returns rows plus direct indices from one repeatable-read snapshot.
 */
export async function readCaseDatabaseSnapshot(
	store: CaseStore,
	args: {
		readonly appId: string;
		readonly restoreScope: RestoreScope;
	},
): Promise<CaseDatabaseSnapshot> {
	return store.readDeviceCaseDatabase({
		appId: args.appId,
		restoreScope: args.restoreScope,
	});
}

/**
 * Hard ceiling on the ancestor walk's hop count. `ancestorDepth`
 * arrives from the client (the form's reachable-chain depth), so the
 * clamp bounds the per-hop SELECTs a crafted request could demand.
 * Real CommCare hierarchies run 2–3 levels; a `parent_type` chain
 * anywhere near 64 is pathological authoring, so within the ceiling
 * the walk covers every depth the validator admits.
 */
const ANCESTOR_WALK_DEPTH_CEILING = 64;

/**
 * Walk the anchor's parent chain through the case-store's `parent`
 * index edges, nearest-first, at most `min(depth, ceiling)` hops.
 * Each hop is one `traverse` call (the tenant-scoped way to fetch a
 * row whose case TYPE isn't known up front — `query` requires a
 * case-type partition). The seen-set terminates data-level cycles.
 *
 * The chain is ENRICHMENT: a missing parent row (dangling
 * `parent_case_id`, cross-tenant parent) ends the walk, and a
 * mid-walk throw degrades to the rows already fetched rather than
 * failing a load whose essential row already succeeded — either
 * way the unreached namespaces read blank in the form, the same
 * shape as an unset property.
 */
async function walkAncestors(
	store: Pick<CaseStore, "traverse">,
	appId: string,
	anchor: CaseRow,
	depth: number,
	deviceCasePatch?: DeviceCaseDatabase,
): Promise<CaseRow[]> {
	const maxDepth = Number.isFinite(depth)
		? Math.min(Math.max(0, Math.floor(depth)), ANCESTOR_WALK_DEPTH_CEILING)
		: 0;
	const ancestors: CaseRow[] = [];
	const seen = new Set<string>([anchor.case_id]);
	let current = anchor;
	try {
		while (current.parent_case_id !== null && ancestors.length < maxDepth) {
			const parents = await store.traverse({
				appId,
				caseId: current.case_id,
				...(deviceCasePatch && { deviceCasePatch }),
				via: ancestorPath(relationStep("parent")),
			});
			const parent = parents[0];
			if (parent === undefined || seen.has(parent.case_id)) break;
			seen.add(parent.case_id);
			ancestors.push(parent);
			current = parent;
		}
	} catch (err) {
		log.warn("[caseDataBinding] ancestor walk failed mid-chain", {
			appId,
			caseId: anchor.case_id,
			fetched: ancestors.length,
			error: err instanceof Error ? err.message : String(err),
		});
	}
	return ancestors;
}

/**
 * The index a generated `caseType` case names its catalog parent by, with
 * its relationship: the one a form's read of the parent walks, under the
 * relationship the app's links under it state (`lib/domain/advancedModule.ts::
 * ancestorLink`), so a form opened on a sample child reads its parent as it
 * reads a submitted child's and a list lists it as it lists one. `parent`
 * under the catalog's relationship where the type has no parent or no
 * document is at hand.
 */
export function sampleParentLink(
	doc: BlueprintDoc | undefined,
	caseType: CaseType,
): {
	readonly parentIdentifier: string;
	readonly parentRelationship: "child" | "extension";
} {
	const fallback = caseType.relationship ?? "child";
	if (doc === undefined || caseType.parent_type === undefined)
		return { parentIdentifier: "parent", parentRelationship: fallback };
	const link = ancestorLink(doc, caseType.name, caseType.parent_type, fallback);
	return {
		parentIdentifier: link.identifier,
		parentRelationship: link.relationship,
	};
}

/**
 * Populate an empty case type with `SAMPLE_CASE_DEFAULT_COUNT`
 * rows. The seed composes from `Date.now()` so back-to-back
 * populates produce different rows; tests needing reproducibility
 * call `CaseStore.generateSampleData` directly with a fixed seed.
 *
 * Accepts the full `CaseType` definition directly — the case-store's
 * `generateSampleData` reads property declarations + optional
 * `parent_type` off the definition. The Server Action at
 * `./caseDataBinding.ts` resolves the `CaseType` out of the
 * supplied `BlueprintDoc` at the request edge and forwards the
 * narrow value here; an unresolved case type surfaces as
 * `CaseTypeNotInBlueprintError` from the action layer, mapped by
 * `mapPopulateSampleCasesError`.
 */
export async function seedSampleCases(
	store: CaseStore,
	args: {
		appId: string;
		caseType: CaseType;
		parentIdentifier: string;
		/** The catalog's relationship where omitted. */
		parentRelationship?: "child" | "extension";
	},
): Promise<PopulateSampleCasesResult> {
	const result = await store.generateSampleData({
		appId: args.appId,
		caseType: args.caseType,
		count: SAMPLE_CASE_DEFAULT_COUNT,
		seed: `${Date.now()}`,
		parentIdentifier: args.parentIdentifier,
		...(args.parentRelationship === undefined
			? {}
			: { parentRelationship: args.parentRelationship }),
	});
	return { kind: "ok", inserted: result.inserted };
}

/**
 * Drop every existing sample row for `(appId, caseType)` and
 * regenerate a fresh `SAMPLE_CASE_DEFAULT_COUNT` population. Mirror
 * of `seedSampleCases` over the case-store's atomic
 * `resetSampleData` method — the delete + regenerate run in one
 * Postgres transaction, so a mid-operation failure rolls back to
 * the pre-call population.
 *
 * `resetSampleData` returns `{ deleted, inserted }`; the
 * `PopulateSampleCasesResult` success arm carries only `inserted`
 * because the user-facing UX names the action "regenerate" rather
 * than "delete then regenerate" — surfacing the deleted count would
 * leak the two-step composition the case-store's atomic contract
 * was designed to hide.
 *
 * The case-store picks a fresh seed at call time (no `seed` arg on
 * `ResetSampleDataArgs`), so the regenerated population differs
 * from the prior one with high probability — what authors expect
 * when iterating on schema + filter changes against fresh sample
 * data.
 */
export async function resetSampleCases(
	store: CaseStore,
	args: {
		appId: string;
		caseType: CaseType;
		parentIdentifier: string;
		/** The catalog's relationship where omitted. */
		parentRelationship?: "child" | "extension";
	},
): Promise<PopulateSampleCasesResult> {
	const result = await store.resetSampleData({
		appId: args.appId,
		caseType: args.caseType,
		count: SAMPLE_CASE_DEFAULT_COUNT,
		parentIdentifier: args.parentIdentifier,
		...(args.parentRelationship === undefined
			? {}
			: { parentRelationship: args.parentRelationship }),
	});
	return { kind: "ok", inserted: result.inserted };
}

// ---------------------------------------------------------------
// Submission envelope
// ---------------------------------------------------------------

/**
 * The server-derived halves `submissionEnvelopeArgs` attaches, all produced
 * by `buildCaseOperationProgramFromDoc` from the same authorized committed
 * doc the action used to resolve its persona, never client structure: the
 * operation program, which carries every case change the form makes (its
 * own case first), and the selection its session holds.
 */
export interface BuiltSubmissionOperations {
	readonly submissionLocation?: ApplySubmissionArgs["submissionLocation"];
	readonly connect?: ConnectSubmissionProgram;
	readonly program?: CaseOperationProgram;
	/** The selection the committed form type and module admit, with the
	 * client's selected ids. It carries no case write. */
	readonly ordinaryAction: OrdinarySubmissionAction;
	/** Form semantics from the authorized committed blueprint. The client
	 * discriminator must match, but never chooses the program. */
	readonly ordinaryFormType: FormType;
	readonly submissionReceipt?: NonNullable<
		ApplySubmissionArgs["submissionReceipt"]
	>;
	readonly captureIntent?: NonNullable<ApplySubmissionArgs["captureIntent"]>;
	readonly selectionOpening?: OpeningReadSet;
}

function canonicalJson(value: unknown): string {
	const normalize = (input: unknown): unknown => {
		if (
			input === null ||
			typeof input === "string" ||
			typeof input === "number" ||
			typeof input === "boolean"
		) {
			return input;
		}
		if (typeof input === "bigint") return { $bigint: input.toString() };
		if (input instanceof Date) return { $date: input.toISOString() };
		if (input instanceof Map) {
			const entries = [...input.entries()].map(([key, entryValue]) => [
				normalize(key),
				normalize(entryValue),
			]);
			entries.sort((a, b) =>
				JSON.stringify(a[0]).localeCompare(JSON.stringify(b[0])),
			);
			return { $map: entries };
		}
		if (input instanceof Set) {
			const entries = [...input].map(normalize);
			entries.sort((a, b) =>
				JSON.stringify(a).localeCompare(JSON.stringify(b)),
			);
			return { $set: entries };
		}
		if (Array.isArray(input)) return input.map(normalize);
		if (typeof input === "object") {
			const normalized: Record<string, unknown> = {};
			for (const key of Object.keys(input).sort()) {
				const entry = (input as Record<string, unknown>)[key];
				if (entry !== undefined) normalized[key] = normalize(entry);
			}
			return normalized;
		}
		return String(input);
	};
	return JSON.stringify(normalize(value));
}

/** Compute the durable entry identity without consulting the current
 * blueprint. This is intentionally the first submission derivation: a receipt
 * accepted under an older capture topology must be adjudicated before today's
 * form/capture structure can reject or erase it. */
export function buildSubmissionReceiptIdentity(args: {
	readonly appId: string;
	readonly identity: ResolvedPreviewIdentity;
	/** Exact Server Action wire object. A pre-deploy scalar `caseId` must stay
	 * structurally unchanged here so a response-lost request still matches the
	 * receipt the older deployment committed. */
	readonly mutation: SubmissionWireMutation;
	readonly projection: CaptureSubmissionProjection;
	readonly viewerTimeZone?: string;
}): SubmissionReceiptIdentity {
	const { entryKey, formUuid } = args.projection;
	const requestDigest = createHash("sha256")
		.update(
			canonicalJson({
				appId: args.appId,
				mutation: {
					...args.mutation,
					entryKey,
					formUuid,
					attachmentRefs: args.projection.attachmentRefs,
				},
				viewerTimeZone: args.viewerTimeZone,
				identity: {
					actorUserId: args.identity.actorUserId,
					ownerId: args.identity.ownerId,
					personaUuid: args.identity.personaUuid,
				},
			}),
		)
		.digest("hex");
	return { entryKey, formUuid, requestDigest };
}

/** Build the schedule from committed repeat nesting and paired concrete rows.
 * Parent positions come with the submitted instance, and cannot supply a
 * different enclosing answer or change the repeat-definition order. */
function caseOperationAnswerScopes(
	doc: BlueprintDoc,
	formUuid: Uuid,
	answers: SubmissionOperationAnswers,
	operations: readonly CaseOperation[],
	referencedByScope: ReadonlyMap<Uuid | undefined, ReadonlySet<Uuid>>,
	appendedRoot: readonly Uuid[] | undefined,
	placements: ReadonlyMap<Uuid, CasePlacement>,
	calculationRoots: ReadonlySet<Uuid>,
	verifiedClasses: ReadonlyMap<SubmissionAnswerEntry, ScalarHeld> | undefined,
	hasSignedOpening: boolean,
	serverEvaluatedAnswers = false,
): Pick<CaseOperationProgram, "scopes" | "scopeOrder" | "effectOrder"> {
	const fields = formExpressionFacts(doc, formUuid)?.fields;
	const bindings = (entries: readonly SubmissionAnswerEntry[]) => {
		const formFields = new Map<Uuid, SubmissionAnswerEntry["value"]>();
		const absentFields = new Set<Uuid>();
		const calculatedClasses = new Map<Uuid, ScalarHeld>();
		const untypedAnswerClasses = new Map<
			Uuid,
			NonNullable<SubmissionAnswerEntry["untypedAnswerClass"]>
		>();
		for (const entry of entries) {
			const { fieldUuid, value, absent, calculatedClass, untypedAnswerClass } =
				entry;
			const field = asUuid(fieldUuid);
			formFields.set(field, value);
			if (absent) absentFields.add(field);
			if (
				untypedAnswerClass === "date" ||
				untypedAnswerClass === "number" ||
				untypedAnswerClass === "boolean" ||
				untypedAnswerClass === "string"
			)
				untypedAnswerClasses.set(field, untypedAnswerClass);
			if (
				absent ||
				typeof value !== "string" ||
				value === "" ||
				!calculationRoots.has(field)
			)
				continue;
			const authored = fields?.get(field);
			if (authored?.hiddenValueSource !== "calculate") continue;
			const verified = verifiedClasses?.get(entry);
			// A text destination cannot tell a numeric branch from a string
			// with exactly the same spelling. Only the replay or a server
			// evaluation can supply that class.
			if (
				(authored.type === "text" ||
					(calculatedClass !== undefined && calculatedClass !== "number") ||
					hasSignedOpening) &&
				!serverEvaluatedAnswers &&
				verified === undefined
			)
				throw new CaptureSubmissionRejectedError(
					"A Hidden Value no longer matches the calculation for this form. You can open the form again to load its current values.",
				);
			const held = verified ?? calculatedClass;
			if (
				held === "string" ||
				held === "date" ||
				held === "boolean" ||
				(held === "number" &&
					(Number.isFinite(Number(value)) ||
						((verified !== undefined || serverEvaluatedAnswers) &&
							(value === "Infinity" || value === "-Infinity"))))
			)
				calculatedClasses.set(field, held);
		}
		return {
			formFields,
			...(absentFields.size > 0 && { absentFields }),
			...(untypedAnswerClasses.size > 0 && { untypedAnswerClasses }),
			...(calculatedClasses.size > 0 && { calculatedClasses }),
		};
	};
	const repeats = caseOperationRepeatScopes(doc, formUuid);
	const supplied = new Map(
		answers.repeats.map((scope) => [scope.repeat, scope]),
	);
	if (
		repeats.length !== supplied.size ||
		answers.repeats.length !== supplied.size ||
		repeats.some((scope) => !supplied.has(scope.repeat))
	)
		throw new CaptureSubmissionRejectedError(
			"The submitted form is missing answers for a repeat its committed case operations run over. Reload the form and submit again.",
		);

	const seenRowKeys = new Set<string>();
	for (const { repeat } of repeats) {
		const scope = supplied.get(repeat);
		if (scope?.rowKeys === undefined) continue;
		if (
			!Array.isArray(scope.rowKeys) ||
			scope.rowKeys.length !== scope.iterations.length
		)
			throw new CaptureSubmissionRejectedError(
				"The submitted form could not match its case IDs to repeat rows. Reload the form and submit again.",
			);
		for (const key of scope.rowKeys) {
			if (!validateUuid(key) || uuidVersion(key) !== 4 || seenRowKeys.has(key))
				throw new CaptureSubmissionRejectedError(
					"The submitted form could not match its case IDs to repeat rows. Reload the form and submit again.",
				);
			seenRowKeys.add(key);
		}
	}
	for (const { repeat, parentRepeat } of repeats) {
		if (
			parentRepeat === undefined &&
			supplied.get(repeat)?.parentIterations !== undefined
		)
			throw new CaptureSubmissionRejectedError(
				"The submitted form could not match its nested repeat rows. Reload the form and submit again.",
			);
	}
	const layout = caseEffectLayout(
		doc,
		formUuid,
		operations,
		appendedRoot,
		false,
		placements,
	);

	const children = new Map<Uuid | undefined, Uuid[]>();
	const rows = new Map<Uuid, Map<number, number[]>>();
	const invalid = () =>
		new CaptureSubmissionRejectedError(
			"The submitted form could not match its nested repeat rows. Reload the form and submit again.",
		);
	for (const { repeat, parentRepeat } of repeats) {
		const scope = supplied.get(repeat);
		if (!scope) throw invalid();
		const positions = scope.parentIterations;
		const siblings = children.get(parentRepeat) ?? [];
		siblings.push(repeat);
		children.set(parentRepeat, siblings);
		const count = scope.iterations.length;
		const instancePositions = scope.instancePositions;
		if (
			instancePositions !== undefined &&
			(!Array.isArray(instancePositions) || instancePositions.length !== count)
		)
			throw invalid();
		const parents =
			parentRepeat === undefined ? undefined : supplied.get(parentRepeat);
		if (
			parents &&
			((positions !== undefined &&
				(!Array.isArray(positions) || positions.length !== count)) ||
				(count > 0 && positions === undefined))
		)
			throw invalid();
		const byParent = new Map<number, number[]>();
		const parentAnswers = parents?.iterations.map(
			(entries) => new Map(entries.map((entry) => [entry.fieldUuid, entry])),
		);
		let previousParent = 0;
		for (const [iteration, entries] of scope.iterations.entries()) {
			const parent = positions?.[iteration] ?? 0;
			if (!Number.isSafeInteger(parent) || parent < previousParent)
				throw invalid();
			previousParent = parent;
			if (parentAnswers !== undefined) {
				const inherited = parentAnswers[parent];
				if (
					inherited === undefined ||
					!sameEnclosingOperationAnswers(inherited, entries)
				)
					throw invalid();
			}
			const siblings = byParent.get(parent) ?? [];
			if (instancePositions !== undefined) {
				const position = instancePositions[iteration];
				const previous = siblings.at(-1);
				if (
					!Number.isSafeInteger(position) ||
					position < 0 ||
					(previous !== undefined && position <= instancePositions[previous])
				)
					throw invalid();
			}
			siblings.push(iteration);
			byParent.set(parent, siblings);
		}
		rows.set(repeat, byParent);
	}
	const form =
		repeats.length > 0 ? formExpressionFacts(doc, formUuid) : undefined;
	const parents = new Map(
		repeats.map(({ repeat, parentRepeat }) => [repeat, parentRepeat]),
	);
	const readsByScope = new Map<
		Uuid | undefined,
		ReadonlyMap<Uuid, readonly Uuid[]>
	>();
	const readsFrom = (scope: Uuid | undefined) => {
		const cached = readsByScope.get(scope);
		if (cached !== undefined) return cached;
		const reads = new Map<Uuid, readonly Uuid[]>();
		const path =
			scope === undefined ? [] : (form?.fields.get(scope)?.repeats ?? []);
		const context = scope === undefined ? [] : [...path, scope];
		if (form !== undefined) {
			for (const field of referencedByScope.get(scope) ?? []) {
				const repeats = form.fields.get(field)?.repeats;
				const last = repeats?.at(-1);
				if (
					repeats &&
					last !== undefined &&
					!context.includes(last) &&
					scalarRepeatPathFrom(form, repeats, context)
				)
					reads.set(field, repeats);
			}
		}
		readsByScope.set(scope, reads);
		return reads;
	};
	const boundAnswers = (
		entries: readonly SubmissionAnswerEntry[],
		scope: Uuid | undefined,
		index: number,
	) => {
		const reads = readsFrom(scope);
		if (reads.size === 0) return bindings(entries);
		const enclosing = new Map<Uuid, number>();
		for (
			let repeat = scope, row = index;
			repeat !== undefined;
			repeat = parents.get(repeat)
		) {
			enclosing.set(repeat, row);
			row = supplied.get(repeat)?.parentIterations?.[row] ?? 0;
		}
		const resolve = (field: Uuid, path: readonly Uuid[]) => {
			let parent = 0;
			for (const repeat of path) {
				const seen = enclosing.get(repeat);
				if (seen !== undefined) {
					parent = seen;
					continue;
				}
				const children = rows.get(repeat)?.get(parent) ?? [];
				if (children.length > 1) throw invalid();
				// An empty scalar path supplies Core's blank string. No row
				// exists to carry a replayed answer class for an untyped write.
				if (children.length === 0)
					return {
						fieldUuid: field,
						value: "",
						absent: true as const,
						...(calculationRoots.has(field) && {
							untypedAnswerClass: "string" as const,
						}),
					};
				parent = children[0];
			}
			const last = path.at(-1) as Uuid;
			return supplied
				.get(last)
				?.iterations[parent]?.find(({ fieldUuid }) => fieldUuid === field);
		};
		const derived = [...reads].flatMap(([field, path]) => {
			const found = resolve(field, path);
			return found === undefined ? [] : [found];
		});
		return bindings([
			...entries.filter(({ fieldUuid }) => !reads.has(asUuid(fieldUuid))),
			...derived,
		]);
	};
	// Each instance gets the ordinal within its actual siblings, followed
	// by those of its enclosing rows. The supplied arrays are flattened by
	// repeat definition, so a flattened index cannot stand for position().
	const positions = new Map<Uuid, ReadonlyMap<Uuid, number>[]>();
	for (const { repeat, parentRepeat } of [...repeats].reverse()) {
		const offsets: ReadonlyMap<Uuid, number>[] = [];
		const enclosing =
			parentRepeat === undefined ? undefined : positions.get(parentRepeat);
		for (const [parent, siblings] of rows.get(repeat) ?? []) {
			for (const [offset, iteration] of siblings.entries()) {
				const row = new Map(enclosing?.[parent]);
				row.set(
					repeat,
					supplied.get(repeat)?.instancePositions?.[iteration] ?? offset,
				);
				offsets[iteration] = row;
			}
		}
		positions.set(repeat, offsets);
	}
	const scopes: OperationScopeIterations[] = [
		{ iterations: [boundAnswers(answers.root, undefined, 0)] },
		...repeats.map(({ repeat }) => ({
			repeat,
			iterations: (supplied.get(repeat)?.iterations ?? []).map(
				(entries, index) => ({
					...boundAnswers(entries, repeat, index),
					repeatPositions: positions.get(repeat)?.[index],
					rowKey: supplied.get(repeat)?.rowKeys?.[index],
				}),
			),
		})),
	];
	if (!layout && !repeats.some((scope) => scope.parentRepeat !== undefined))
		return { scopes };

	if (layout)
		return {
			scopes,
			effectOrder: authoredCaseEffectOrder(
				layout,
				rows,
				answers.root,
				supplied,
			),
		};

	const scopeOrder: NonNullable<CaseOperationProgram["scopeOrder"]>[number][] =
		[{ iteration: 0 }];
	const appendChildren = (
		enclosing: Uuid | undefined,
		parent: number,
	): void => {
		for (const repeat of children.get(enclosing) ?? []) {
			for (const iteration of rows.get(repeat)?.get(parent) ?? []) {
				appendChildren(repeat, iteration);
				scopeOrder.push({ repeat, iteration });
			}
		}
	};
	appendChildren(undefined, 0);
	return { scopes, scopeOrder };
}

/** Expand the committed case placements over the submission's concrete rows. */
function authoredCaseEffectOrder(
	layout: NonNullable<ReturnType<typeof caseEffectLayout>>,
	rows: ReadonlyMap<Uuid, ReadonlyMap<number, readonly number[]>>,
	rootAnswers: readonly SubmissionAnswerEntry[],
	supplied: ReadonlyMap<string, SubmissionOperationAnswers["repeats"][number]>,
): NonNullable<CaseOperationProgram["effectOrder"]> {
	const effects: NonNullable<CaseOperationProgram["effectOrder"]>[number][] =
		[];
	const walk = (
		nodes: typeof layout,
		repeat: Uuid | undefined,
		iteration: number,
		answers: ReadonlyMap<string, SubmissionAnswerEntry>,
	) => {
		for (const node of nodes) {
			switch (node.kind) {
				case "generated":
					effects.push({
						repeat,
						iteration,
						operationUuids: node.operations.map((operation) => operation.uuid),
					});
					break;
				case "positioned": {
					const entry = answers.get(node.fieldUuid);
					if (entry === undefined || entry.value !== "")
						throw new CaptureSubmissionRejectedError(
							"The submitted form is missing the position of a case change. Reload the form and submit again.",
						);
					effects.push({
						repeat,
						iteration,
						operationUuids: [node.operation.uuid],
						...(entry.absent && { absent: true }),
					});
					break;
				}
				case "relevant-group":
					walk(node.children, repeat, iteration, answers);
					break;
				case "repeat":
					for (const row of rows.get(node.repeat)?.get(iteration) ?? []) {
						const entries = supplied.get(node.repeat)?.iterations[row] ?? [];
						walk(
							node.children,
							node.repeat,
							row,
							new Map(entries.map((entry) => [entry.fieldUuid, entry])),
						);
					}
			}
		}
	};
	walk(
		layout,
		undefined,
		0,
		new Map(rootAnswers.map((entry) => [entry.fieldUuid, entry])),
	);
	return effects;
}

function sameEnclosingOperationAnswers(
	inherited: ReadonlyMap<string, SubmissionAnswerEntry>,
	entries: readonly SubmissionAnswerEntry[],
): boolean {
	const answers = new Map(entries.map((entry) => [entry.fieldUuid, entry]));
	return [...inherited].every(([field, value]) =>
		deepEqual(value, answers.get(field)),
	);
}

/**
 * Build the storage executor's `CaseOperationProgram` from the
 * COMMITTED doc — the server is the structural authority, consuming
 * only the client's answer values and iteration counts. The `operations`
 * arm stays absent only when the committed form holds no operations.
 * Missing final-protocol identity, a missing committed form, or absent
 * answer bags for an operation-bearing form rejects the whole submission;
 * none can fall back to a submission that changes no case.
 *
 * Everything structural derives from the shared `caseOperationOrder`
 * analyses over the committed doc: canonical `(order, uuid)` operation sequence,
 * root-then-post-order multiplicity scopes (every scope present even
 * with zero client iterations — the executor requires the entry),
 * transitive producer guards resolved to their condition ASTs, and
 * the immutable expression snapshot types. Identity rides
 * server-resolved: `sessionUser`/`sessionContext` from the
 * authenticated preview identity, never the client.
 *
 * When that exact program carries lookup references, this I/O half also
 * projects their table ids through the canonical production occurrence
 * registry and attaches the Project-authorized, worker-visible rows and types.
 * An opened form uses those captured in its signed opening.
 * A carrier-free program takes the loader's empty-id fast path and performs no
 * lookup read.
 */
interface AppTestCaseOpening {
	readonly primaryCaseIds: readonly string[];
	/** Check the held IDs, record types and worker's restore without
	 * replacing the current records a write condition reads under lock. */
	readonly selectionOnly?: true;
	readonly startedAt?: string;
	readonly firstMenuSupplier?: Uuid;
	readonly datums?: Readonly<Record<string, string>>;
	readonly reads: OpeningReadSet;
	readonly createIds?: Readonly<Record<string, string>>;
}

export async function buildSubmissionOperationProgram(args: {
	readonly appId: string;
	/** The committed app, its blueprint hydrated where it was loaded. */
	readonly committedApp: {
		readonly blueprint: BlueprintDoc;
		readonly mutation_seq: AppDoc["mutation_seq"];
	};
	readonly blueprintDigest: string;
	readonly opening?: FormOpeningProjection;
	readonly searchFrames?: readonly CompletedFormSearch[];
	readonly testOpening?: AppTestCaseOpening;
	/** Set only by the App Test server, which evaluates the form itself. */
	readonly serverEvaluatedAnswers?: true;
	readonly identity: ResolvedPreviewIdentity;
	/** The device the form ran on, whose session context values a case
	 *  operation writing one writes. */
	readonly device: PreviewDevice;
	readonly lookupScope: PreviewLookupScope;
	/** An authorized pinned snapshot, used by disposable workflow tests. */
	readonly lookupTableSchemas?: LookupTableSchemas;
	readonly mutation: SubmissionMutation;
	/** Exact unnormalized request used only for durable receipt identity. */
	readonly receiptMutation?: SubmissionWireMutation;
	readonly projection: CaptureSubmissionProjection;
	readonly viewerTimeZone?: string;
	/** The ids of the places the entry's device snapshot held when the form
	 * opened, which an owner moved to a place is resolved among. Absent, the
	 * entry carried no snapshot of places, and they are read now. */
	readonly testWorkerGroups?: WorkerRestoreScope["groups"];
	readonly entryGroupOwner?: string;
	readonly workerPlaceIds?: readonly string[];
}): Promise<BuiltSubmissionOperations> {
	const receiptIdentity = buildSubmissionReceiptIdentity({
		appId: args.appId,
		identity: args.identity,
		mutation: args.receiptMutation ?? args.mutation,
		projection: args.projection,
		...(args.viewerTimeZone === undefined
			? {}
			: { viewerTimeZone: args.viewerTimeZone }),
	});

	const app = args.committedApp;
	const doc = app.blueprint;
	if (app.blueprint.forms[args.projection.formUuid] === undefined) {
		throw new CaptureSubmissionRejectedError(
			"The submitted form no longer exists in the committed app.",
		);
	}
	/* A device resolves an owner moved to a place among the places its
	 * `locations` fixture holds, so the program carries exactly those: the
	 * ones the form opened with, or, for an entry that carried none, the
	 * worker's places now. */
	const content = formContentUuid(app.blueprint, args.projection.formUuid);
	const movesOwnerToPlace = (
		app.blueprint.forms[content]?.caseOperations ?? []
	).some(operationOwnerMovesToPlace);
	const workerScope =
		(app.blueprint.appSettings.caseSharing && !args.testWorkerGroups) ||
		args.opening !== undefined
			? await resolveRestoreScope({
					appId: args.appId,
					projectId: args.lookupScope.projectId,
					identity: args.identity,
					blueprint: app.blueprint,
				})
			: undefined;
	const built = await buildCaseOperationProgramWithRuntime({
		workerGroups: args.testWorkerGroups ?? workerScope?.groups,
		workerScopeRevision: workerScope?.revisions,
		blueprint: doc,
		mutation: args.mutation,
		projection: args.projection,
		identity: args.identity,
		device: args.device,
		opening: args.opening,
		searchFrames: args.searchFrames,
		testOpening: args.testOpening,
		serverEvaluatedAnswers: args.serverEvaluatedAnswers,
		...(args.opening && { currentOwnerIds: workerScope?.ownerIds }),
		...(movesOwnerToPlace && {
			workerPlaceIds:
				args.workerPlaceIds ??
				(await workerPlaceIds(
					args.appId,
					app.blueprint,
					args.identity.personaUuid,
				)),
		}),
		...(args.viewerTimeZone !== undefined && {
			viewerTimeZone: args.viewerTimeZone,
		}),
	});
	if (
		workerScope &&
		built.program?.groupDefaults &&
		built.program.groupDefaults.owner !== args.entryGroupOwner
	)
		throw new CaptureSubmissionRejectedError(
			"The group that receives new cases changed. You can reopen the form with the worker's current groups.",
		);

	/* Attach the program's worker lookup projection before the
	 * capture intent, so both augmentations ride one returned value. A
	 * program-free submission has nothing to look up but must still reach
	 * the receipt below — that receipt is what makes such a form's
	 * retry replay instead of repeating its case effects. */
	const withLookups = await withProgramLookupTableSchemas(
		built,
		doc,
		args.lookupScope,
		args.opening
			? workerLookupSchemas(
					args.lookupScope.projectId,
					restoreOpeningLookup(args.opening.lookup),
				)
			: args.lookupTableSchemas,
	);

	const capture = capturesDeviceLocation(
		app.blueprint,
		app.blueprint.forms[
			formContentUuid(app.blueprint, args.projection.formUuid)
		],
	);
	const fix = args.mutation.locationFix;
	if (
		fix !== undefined &&
		(!capture ||
			!previewPlatformRules(args.device.platform).automaticLocation ||
			!deviceLocationSchema.safeParse(fix).success)
	)
		throw new CaptureSubmissionRejectedError(
			"This form could not use the supplied device location. Open it again with the current app and Preview phone settings.",
		);
	const metadata = capture ? { submissionLocation: fix ?? null } : {};
	const validated = args.projection;
	const allowedAttachments = Object.values(app.blueprint.fields).flatMap(
		(field) => {
			if (!isCaptureFieldKind(field.kind)) return [];
			const path = committedCapturePath(app.blueprint, field.uuid);
			if (path === undefined || path.formUuid !== content) return [];
			return [
				{
					fieldUuid: field.uuid,
					instancePathTemplate: path.instancePathTemplate,
					captureKind: field.kind,
					acceptedFormats: CAPTURE_EXTENSIONS_BY_KIND[field.kind].map(
						(extension) => ({
							extension,
							contentType: captureContentType(extension),
						}),
					),
				},
			];
		},
	);
	// An empty projection from a capture-capable form still participates in
	// the entry-key replay protocol. Otherwise a retry after a committed
	// nonempty submission could bypass its receipt and repeat case effects.
	if (
		validated.attachmentRefs.length === 0 &&
		allowedAttachments.length === 0
	) {
		return {
			...withLookups,
			...metadata,
			submissionReceipt: {
				...receiptIdentity,
				expectedAppMutationSeq: app.mutation_seq,
				blueprintDigest: args.blueprintDigest,
			},
		};
	}
	const captureIntentWithoutDigest = {
		entryKey: validated.entryKey,
		formUuid: validated.formUuid,
		expectedAppMutationSeq: app.mutation_seq,
		requestDigest: receiptIdentity.requestDigest,
		attachments: validated.attachmentRefs,
		allowedAttachments,
	};
	return {
		...withLookups,
		...metadata,
		submissionReceipt: {
			...receiptIdentity,
			expectedAppMutationSeq: app.mutation_seq,
			blueprintDigest: args.blueprintDigest,
		},
		captureIntent: {
			...captureIntentWithoutDigest,
		},
	};
}

/**
 * Attach the Project-authorized lookup projection the program's own
 * operations reference. Returning the program untouched when
 * it carries no references is the loader's empty-id fast path, so a
 * carrier-free submission performs no lookup read at all.
 */
async function withProgramLookupTableSchemas(
	built: BuiltSubmissionOperations,
	blueprint: BlueprintDoc,
	lookupScope: PreviewLookupScope,
	pinnedSchemas?: LookupTableSchemas,
): Promise<BuiltSubmissionOperations> {
	if (built.program === undefined) return built;
	const lookupTableSchemas =
		pinnedSchemas ??
		(await loadLookupTableSchemas(
			lookupScope,
			caseOperationProgramLookupTableIds(
				blueprint,
				built.program.operations.map(({ operation }) => operation.uuid),
			),
		));
	if (lookupTableSchemas === undefined) return built;
	return {
		...built,
		program: { ...built.program, lookupTableSchemas },
	};
}

/** The slots of the committed form the program evaluates: every operation
 * slot and the form's open and close conditions. */
function programSlot(slot: string): boolean {
	return (
		slot.startsWith("case_operation_") ||
		slot === "form_open_condition" ||
		slot === "form_close_condition"
	);
}

function bindProgramChoices(
	value: Expression,
	options: ReturnType<typeof expressionFacts>["options"],
) {
	return mapExpressionAst(value, {
		mapTerm: (term) =>
			term.kind === "choice"
				? { kind: "literal", value: choiceValue(term, options) }
				: term,
	});
}

/**
 * SQL executes a committed program without the form's option catalog. Resolve
 * static choice identities once, in that same committed snapshot, to the saved
 * option values the device compares. The registry covers every operation slot
 * and the form's open and close conditions.
 */
function committedProgramForm(
	doc: BlueprintDoc,
	formUuid: Uuid,
): {
	readonly operations: readonly CaseOperation[];
	readonly openCondition?: Expression;
	readonly closeCondition?: Expression;
} {
	const form = structuredClone(doc.forms[formUuid]);
	// The slots rewritten are the cloned form's own: the rest is read only.
	const projected = {
		fields: doc.fields,
		modules: doc.modules,
		localization: doc.localization,
		forms: { ...doc.forms, [formUuid]: form },
	};
	const options = expressionFacts(doc).options;
	rewriteExpressionSlotValues(
		projected,
		{ entity: "form", uuid: formUuid },
		(value, ref) => {
			if (!programSlot(ref.slot) || !isExpression(value)) return value;
			return bindProgramChoices(value, options);
		},
	);
	const operations = orderedCaseOperations(form).map((operation) =>
		operationWithSharedLookups(doc, formUuid, operation),
	);
	return {
		operations,
		...(form?.openCondition === undefined
			? {}
			: { openCondition: form.openCondition }),
		...(form?.closeCondition === undefined
			? {}
			: { closeCondition: form.closeCondition }),
	};
}

/**
 * The pure half: derive the program from ONE committed blueprint. The
 * I/O wrapper above owns the doc load; acceptance tests drive this
 * directly against the storage executor.
 */
interface CaseOperationProgramInput {
	readonly currentOwnerIds?: readonly string[];
	/** The committed app, hydrated where it was loaded: the form facts the
	 * program carries (each answer's type and what CommCare holds it as) read
	 * the form's structure, field parents included. */
	readonly blueprint: BlueprintDoc;
	readonly opening?: FormOpeningProjection;
	readonly searchFrames?: readonly CompletedFormSearch[];
	readonly testOpening?: AppTestCaseOpening;
	/** Set only by the App Test server, which evaluates the form itself. */
	readonly serverEvaluatedAnswers?: true;
	readonly mutation: SubmissionMutation;
	readonly projection: CaptureSubmissionProjection;
	readonly identity: ResolvedPreviewIdentity;
	/** The device the form ran on (`previewDevice.ts`). */
	readonly device: PreviewDevice;
	/** The ids of the places the worker's `locations` fixture holds, read by
	 * the I/O half when an operation moves its owner to a place. */
	readonly workerGroups?: WorkerRestoreScope["groups"];
	readonly workerScopeRevision?: WorkerRestoreScope["revisions"];
	readonly workerPlaceIds?: readonly string[];
	readonly viewerTimeZone?: string;
}

export function buildCaseOperationProgramFromDoc(
	args: CaseOperationProgramInput,
): BuiltSubmissionOperations {
	const program = deriveCaseOperationProgram(args);
	const request = program.next();
	if (request.done) return request.value;
	return finishedCaseOperationProgram(
		program.next(requireNoCaseCalculations(request.value)),
	);
}

export async function buildCaseOperationProgramWithRuntime(
	args: CaseOperationProgramInput,
): Promise<BuiltSubmissionOperations> {
	const program = deriveCaseOperationProgram(args);
	const request = program.next();
	if (request.done) return request.value;
	const verified = await verifySubmissionCaseCalculations(request.value);
	return finishedCaseOperationProgram(program.next(verified));
}

function finishedCaseOperationProgram(
	step: IteratorResult<CaseCalculationVerification, BuiltSubmissionOperations>,
): BuiltSubmissionOperations {
	if (!step.done)
		throw new Error("Expected one calculation verification per submission.");
	return step.value;
}

function* deriveCaseOperationProgram(
	args: CaseOperationProgramInput,
): Generator<
	CaseCalculationVerification,
	BuiltSubmissionOperations,
	ReadonlyMap<SubmissionAnswerEntry, ScalarHeld> | undefined
> {
	const { mutation } = args;
	const entryUuid = args.projection.formUuid;
	const doc = args.blueprint;
	const formUuid = formContentUuid(doc, entryUuid);
	const form = doc.forms[formUuid];
	if (form === undefined) {
		throw new CaptureSubmissionRejectedError(
			"The submitted form no longer exists in the committed app.",
		);
	}
	if (args.mutation.kind !== form.type) {
		throw new CaptureSubmissionRejectedError(
			`The submitted form says it is ${args.mutation.kind}, but the committed form is ${form.type}. Reload the form and submit again.`,
		);
	}
	const caseTypeSchemas = buildCaseTypeMap(doc);
	const record = formEntryRecord(doc, entryUuid);
	// A calculated ID or a choice already accepted by a signed entry can
	// replace the primary record. Only its own IDs carry that authority.
	const opening = args.opening;
	const primaryIds =
		opening?.primaryCaseIds ?? args.testOpening?.primaryCaseIds;
	const cases = opening?.cases ?? args.testOpening?.reads.cases;
	let openingRows:
		| readonly { case_id: string; case_type: string }[]
		| undefined;
	if (
		primaryIds &&
		cases &&
		record.requiresCase &&
		(record.calculatedId ||
			ownFormChoice(doc, entryUuid)?.source.kind === "choose")
	) {
		const ids = new Set(primaryIds);
		openingRows = cases.rows.filter(({ case_id }) => ids.has(case_id));
	} else if (
		opening?.firstMenuSupplier ||
		opening?.recordSelection ||
		args.testOpening?.firstMenuSupplier
	) {
		openingRows = cases?.rows;
	}
	const ordinaryAction = committedSelection(
		form,
		record,
		mutation,
		openingRows,
	);
	const sites = connectActivitySites(doc, formUuid);
	const openingReads: OpeningReadSet | undefined = args.opening
		? {
				currentOwnerIds: args.currentOwnerIds ?? [args.identity.ownerId],
				...(args.identity.withoutWorkerProfileRecords && {
					withoutWorkerProfileRecords: true,
				}),
				aliasLinks: args.opening.aliasLinks,
				submittedCaseIds: args.opening.submittedCaseIds,
				androidEndpointBlankCases: args.opening.androidEndpointBlankCases,
				cases: restoreOpeningCases(args.opening.cases),
				locations: args.opening.cases.locations,
			}
		: args.testOpening?.selectionOnly
			? undefined
			: args.testOpening?.reads;
	const selectionOnly =
		openingReads && ordinaryAction.kind === "followup"
			? { selectionOpening: openingReads }
			: {};
	const ordinaryStructure = {
		...(args.testOpening?.selectionOnly && {
			selectionOpening: args.testOpening.reads,
		}),
		...(sites.length || mutation.activities !== undefined
			? { connect: { sites, occurrences: mutation.activities } }
			: {}),
		ordinaryAction,
		ordinaryFormType: form.type,
	};
	const committed = committedProgramForm(doc, formUuid);
	const entryMenu = moduleUuidOfForm(doc, entryUuid);
	const noOwnSelection =
		!!doc.forms[entryUuid]?.shadowOf && !record.requiresCase;
	const readsWorkerAlongsideRepeat =
		record.caseType === USERCASE_CASE_TYPE &&
		entryMenu !== undefined &&
		menuEmittedAdvanced(doc, entryMenu) &&
		committed.operations.some(
			(op) =>
				op.action === "update" &&
				op.target.kind === "worker-record" &&
				op.forEach !== undefined,
		);
	// An omitted own load or an input-only advanced worker load has no
	// submitted case block. The ordinary entry selection stays authorized.
	const operations =
		form.type === "followup" && (noOwnSelection || readsWorkerAlongsideRepeat)
			? committed.operations.filter(
					(op) =>
						op.action !== "own" ||
						ownCaseOperationHasEffects(op) ||
						(!noOwnSelection && op.placement?.kind === "save-to-case"),
				)
			: committed.operations;
	if (operations.length === 0 && mutation.entrySupplies === undefined)
		return { ...ordinaryStructure, ...selectionOnly };
	const entryCaseKeys = entryNamedCreates(doc, entryUuid);
	const suppliedCaseIds = new Map<Uuid, string>();
	if (mutation.entrySupplies !== undefined) {
		const parsed = creationLaunchSchema.safeParse(mutation.entrySupplies);
		if (!parsed.success)
			throw new CaptureSubmissionRejectedError(
				"These deep link case IDs are incomplete. Open the link again.",
			);
		const launch = parsed.data;
		const target = entryPointByUuid(doc, launch.entryPointUuid)?.target;
		if (target?.kind !== "form" || target.formUuid !== formUuid)
			throw new CaptureSubmissionRejectedError(
				"The deep link no longer opens this form. Open its current link and try again.",
			);
		const requirements = entryPointRequirements(doc, target);
		if (!requirements.available)
			throw new CaptureSubmissionRejectedError(requirements.message);
		const issue = suppliedCreationIssue(
			requirements.requiredCreations,
			launch.creations,
		);
		if (issue) throw new CaptureSubmissionRejectedError(issue);
		for (const creation of launch.creations) {
			if (!entryCaseKeys.has(creation.operationUuid))
				throw new CaptureSubmissionRejectedError(
					"The form no longer creates a case named by this deep link. Open the current link and try again.",
				);
			suppliedCaseIds.set(creation.operationUuid, creation.caseId);
		}
	}
	if (operations.length === 0)
		return { ...ordinaryStructure, ...selectionOnly };
	/* A client that sent no answers sent none for any question: a form whose
	 * operations read none (an own case that only touches the case it
	 * loaded) needs none, and one whose operations read a question, or run
	 * over a repeat, is refused below by the same staleness checks as a
	 * client that sent too few, before any empty binding could blank-write a
	 * property. */

	const plannedPlacements = planPlacements(doc, formUuid).placements;
	const order = analyzeCaseOperationTargetOrder(
		doc,
		formUuid,
		operations,
		plannedPlacements,
	);
	const {
		guards,
		expressionSnapshotTypes: snapshotTypes,
		directTargetTypes,
	} = order;
	const operationsByUuid = new Map(operations.map((op) => [op.uuid, op]));
	const own = operations.find((operation) => operation.action === "own");
	const sharedLeaves =
		own !== undefined &&
		(ordinaryAction.kind === "followup" || ordinaryAction.kind === "close") &&
		ordinaryAction.selection.kind === "multiple"
			? sharedCaseUpdateLeaves(
					doc,
					formUuid,
					own,
					planGeneratedNodes(doc, formUuid),
				)
			: undefined;
	const caseWire = planFormCaseWire(doc, formUuid, { captures: true });
	let generatedPaths: ReturnType<typeof generatedNodePaths> | undefined;
	const advancedLoads = new Map(
		caseWire.kind === "advanced"
			? caseWire.actions.load_update_cases.map(
					(load) => [load.case_tag, load] as const,
				)
			: [],
	);
	// planFormCaseWire merges a load's case properties in committed order.
	// Keep the same source for both the submitted write and a later read,
	// even if the winning answer is absent or unchanged.
	const advancedUpdateSources = updateSourcesByLoad(
		operations.flatMap((operation) => {
			const placement = plannedPlacements.get(operation.uuid)?.placement;
			return placement?.kind === "advanced" && advancedLoads.has(placement.tag)
				? [[placement.tag, operation] as const]
				: [];
		}),
	);
	const advancedOpen = new Map(
		caseWire.kind === "advanced"
			? caseWire.actions.open_cases.map(
					(open) => [open.case_tag, open] as const,
				)
			: [],
	);
	const openedSessionData = args.opening?.sessionData;
	const authoredCaseChanges = new Set(
		caseWire.saveToCase.flatMap(({ subject }) =>
			subject.kind === "operation" ? [subject.operationUuid] : [],
		),
	);
	const linkEffects = directLinkEffects(
		doc,
		formUuid,
		record.contentCaseType,
		order,
		entryUuid,
	);
	const ownSaveToCase = own !== undefined && authoredCaseChanges.has(own.uuid);
	// The same question can also supply a trimmed sibling. Follow the path
	// chosen by this update for both the edit comparison and the saved value.
	const basicDirectAnswers = new Set<string>();
	if (caseWire.kind === "basic" && own && basicOwnUpdate(form.type, own)) {
		const updates = caseWire.actions.update_case.update;
		let locations: ReturnType<typeof collectFieldLocations> | undefined;
		for (const [field, views] of formCaseWriteViews(doc, formUuid)) {
			for (const view of views) {
				if (view.basicScalar !== "direct" || view.operationUuid !== own.uuid)
					continue;
				const key = view.property === "case_name" ? "name" : view.property;
				const path = updates[key]?.question_path;
				locations ??= collectFieldLocations(doc, formUuid);
				if (path && path === locations.get(field)?.path.toXPath())
					basicDirectAnswers.add(view.property);
			}
		}
	}
	const severalOwn = ownSaveToCase && caseSlotFacts(doc, formUuid).severalCases;
	const ownCase =
		own === undefined || record.caseType === undefined || form.type === "survey"
			? undefined
			: {
					caseType: record.caseType,
					formType: form.type,
					...(form.type === "registration" &&
					committed.openCondition !== undefined
						? { openCondition: committed.openCondition }
						: {}),
					...(form.type !== "followup" && committed.closeCondition !== undefined
						? { closeCondition: committed.closeCondition }
						: {}),
				};
	if (own !== undefined && ownCase === undefined) {
		throw new CaptureSubmissionRejectedError(
			"This form's own case no longer matches its menu. Reload the form and submit again.",
		);
	}
	/* A registration's create runs under its open condition, so every
	 * operation that names the case it creates inherits that condition, as a
	 * consumer of any conditional create inherits its producer's. */
	const ownOpenCondition = ownCase?.openCondition;

	const appendedRoot = appendedRootCaseOperations(
		doc,
		formUuid,
		operations,
		caseWire,
		plannedPlacements,
	);

	/* A question's answer saved as it is to the own case of a form that
	 * updates it, or to the worker's record, saves nothing while the question
	 * takes no part in the submission, as the wire's `count(path) > 0`
	 * relevance on that row has it (`lib/commcare/xform/caseOps.ts`). */
	const absentRootFields = new Set(
		(mutation.operationAnswers?.root ?? [])
			.filter((entry) => entry.absent === true)
			.map((entry) => entry.fieldUuid),
	);
	const keepsAbsentAnswerWrites = (operation: CaseOperation): boolean =>
		operation.forEach !== undefined ||
		!(
			(operation.action === "own" && form.type !== "registration") ||
			(operation.action === "update" &&
				operation.target.kind === "worker-record")
		);
	const facts =
		externalIdCalendarDayField(own) !== undefined ||
		own?.name?.kind === "format-date" ||
		own?.writes?.some(({ value }) => value.kind === "date-coerce") === true
			? caseSlotFacts(doc, formUuid)
			: undefined;
	const basicOwnDaySlot =
		entryUuid === formUuid &&
		(form.type === "followup" || form.type === "close") &&
		facts?.moduleUuid !== undefined &&
		!menuEmittedAdvanced(doc, facts.moduleUuid) &&
		basicCaseSlots(doc, formUuid).ownBasic;
	const externalIdDayValue = (
		operation: CaseOperation,
		write: CaseOperationWrite,
	) =>
		basicOwnDaySlot && facts !== undefined && operation.action === "own"
			? basicOwnExternalIdDayValue(facts, write)
			: undefined;
	const nameDayField = (operation: CaseOperation) => {
		if (!basicOwnDaySlot || facts === undefined) return;
		const answer = basicOwnNameCalendarDay(facts, operation);
		return answer === undefined ? undefined : bareRead(answer);
	};
	const withoutAbsentAnswerWrites = (
		operation: CaseOperation,
	): CaseOperation => {
		if (
			absentRootFields.size === 0 ||
			operation.writes === undefined ||
			operation.forEach !== undefined
		)
			return operation;
		const writes = operation.writes.filter((write) => {
			// HQ emits the linked case block even if its answer leaf is absent.
			if (write.via !== undefined) return true;
			if (!write.requiresPresentAnswer && keepsAbsentAnswerWrites(operation))
				return true;
			const day = externalIdDayValue(operation, write);
			if (day !== undefined) return !absentRootFields.has(day.field);
			if (
				basicOwnDaySlot &&
				facts !== undefined &&
				operation.action === "own"
			) {
				const propertyDay = basicOwnPropertyCalendarDay(facts, write);
				const field =
					propertyDay === undefined ? undefined : bareRead(propertyDay);
				if (field !== undefined) return !absentRootFields.has(field);
			}
			const savesToWorker =
				operation.action === "update" &&
				operation.target.kind === "worker-record";
			const answer = caseWriteValueField(
				write.requiresPresentAnswer || savesToWorker
					? (caseWriteCalendarDayRead(doc, write.value) ?? write.value)
					: write.value,
			);
			return (
				answer === undefined ||
				answer.link ||
				!absentRootFields.has(answer.field as string)
			);
		});
		return writes.length === operation.writes.length
			? operation
			: { ...operation, writes };
	};
	const formFacts = formExpressionFacts(doc, formUuid);
	const envelopeOperations = operations.map((committedOperation) => {
		const actualType = entryOperationCaseType(
			doc,
			entryUuid,
			committedOperation,
		);
		const workerSelection = sharedWorkerTarget(
			doc,
			entryUuid,
			committedOperation,
		);
		let boundOperation: CaseOperation =
			actualType !== undefined &&
			workerSelection !== undefined &&
			committedOperation.action === "update"
				? {
						...committedOperation,
						caseType: actualType,
						target: {
							kind: "expression",
							expr: {
								kind: "term",
								term: {
									kind: "session-datum",
									datum: { kind: "form-selection", selection: workerSelection },
								},
							},
						},
					}
				: actualType !== undefined &&
						committedOperation.action !== "own" &&
						committedOperation.caseType !== actualType
					? { ...committedOperation, caseType: actualType }
					: committedOperation;
		const sources = advancedUpdateSources.get(committedOperation.uuid);
		if (sources) {
			const supplies = (key: string) =>
				sources.get(key) === committedOperation.uuid;
			boundOperation = {
				...boundOperation,
				...(boundOperation.writes && {
					writes: boundOperation.writes.filter(({ property, via }) =>
						supplies(loadUpdateKey(property, via)),
					),
				}),
				...(!supplies("case_name") && {
					name: undefined,
					nameOnlyIfChanged: undefined,
					rename: undefined,
					renameCondition: undefined,
					renameOnlyIfChanged: undefined,
				}),
				...(!supplies("owner_id") && {
					owner: undefined,
					ownerCondition: undefined,
					ownerOnlyIfChanged: undefined,
				}),
			};
		}
		const route = boundOperation.writes?.find(
			(write) => !write.fromLinkedRecord && isParentUserWritePath(write.via),
		);
		const parentUserCaseTypes =
			route &&
			actualType &&
			parentUserWriteCaseTypes(route.via, actualType, [
				...caseTypeSchemas.values(),
			]);
		if (route && !parentUserCaseTypes)
			throw new CaptureSubmissionRejectedError(
				"The linked cases no longer match this form. Reopen it to load the current case types.",
			);
		const placement = plannedPlacements.get(committedOperation.uuid)?.placement;
		const basicWorker =
			placement?.kind === "basic" && placement.slot === "usercase";
		const load =
			placement?.kind === "advanced"
				? advancedLoads.get(placement.tag)
				: undefined;
		const advancedWorkerLoad = load?.auto_select?.mode === "usercase";
		const workerUpdates =
			basicWorker && caseWire.kind === "basic"
				? caseWire.actions.usercase_update.update
				: advancedWorkerLoad
					? load?.case_properties
					: undefined;
		const nativeUpdateAnswerLeaves =
			load !== undefined ||
			basicWorker ||
			(boundOperation.action === "own" &&
				form.type !== "registration" &&
				caseWire.kind === "basic" &&
				!ownSaveToCase);
		// HQ's native case actions emit count(answer) > 0 on their direct
		// update leaves, even on an Open and on a non-primary load.
		const withNativePresence =
			(placement?.kind === "advanced" || basicWorker) && boundOperation.writes
				? {
						...boundOperation,
						writes: boundOperation.writes.map((write) => {
							// A worker-record update takes its fixed text directly
							// unless another write supplied a trimmed sibling.
							const path =
								workerUpdates?.[loadUpdateKey(write.property, write.via)]
									?.question_path;
							if (path && writesFixedTextColumn(write)) {
								generatedPaths ??= generatedNodePaths(doc, formUuid, null);
								if (generatedPaths.get(path)?.purpose !== "trimmed")
									write = { ...write, nativeScalar: "raw" };
							}
							if (basicWorker) return write;
							const source =
								caseWriteCalendarDayRead(doc, write.value) ?? write.value;
							return caseWriteValueField(source)?.link === false
								? { ...write, requiresPresentAnswer: true as const }
								: write;
						}),
					}
				: boundOperation;
		let operation = withoutAbsentAnswerWrites(withNativePresence);
		if (advancedWorkerLoad && operation.action === "update") {
			const omitted = (value: Expression | undefined) => {
				const field = value === undefined ? undefined : bareRead(value);
				return field !== undefined && absentRootFields.has(field);
			};
			operation = {
				...operation,
				...(omitted(operation.rename) && {
					rename: undefined,
					renameOnlyIfChanged: undefined,
				}),
				...(omitted(operation.owner) && {
					owner: undefined,
					ownerOnlyIfChanged: undefined,
				}),
			};
		}

		const calendarName = nameDayField(boundOperation);
		if (
			operation.action === "own" &&
			calendarName !== undefined &&
			absentRootFields.has(calendarName)
		) {
			const { name: _name, ...otherEffects } = operation;
			operation = otherEffects;
		}
		const guardConditions = [...(guards.get(operation.uuid) ?? [])]
			.map((uuid) => operationsByUuid.get(uuid)?.condition)
			.filter((condition): condition is Expression => condition !== undefined);
		if (
			ownOpenCondition !== undefined &&
			own !== undefined &&
			operation.uuid !== own.uuid &&
			caseOperationDependencyUuids(operation).has(own.uuid)
		) {
			guardConditions.push(ownOpenCondition);
		}
		const snapshot = snapshotTypes.get(operation.uuid);
		const producer =
			committedOperation.target?.kind === "op"
				? operationsByUuid.get(committedOperation.target.opUuid)
				: undefined;
		const dateOverwrite = dateRetypeOverwrite(
			doc,
			formUuid,
			operation,
			producer,
		);
		const viaCaseTypes = viaDestinationTypes(
			operation,
			actualType,
			doc.caseTypes ?? [],
		);

		const indexDatums =
			placement?.kind === "advanced"
				? advancedOpen.get(placement.tag)?.case_indices
				: undefined;
		const nativeEntryLinkIds = new Map<number, string>();
		if (openedSessionData !== undefined) {
			for (const [index, link] of (indexDatums ?? []).entries()) {
				if (!advancedLoads.has(link.tag)) continue;
				// Native Open Case indexes read the original tag. HQ only
				// adjusts the ID read by the load's own Update or Close.
				const datum = advancedLoadDatumId(link.tag);
				if (Object.hasOwn(openedSessionData, datum))
					nativeEntryLinkIds.set(index, openedSessionData[datum]);
			}
		}
		const loadKeys =
			load === undefined ? [] : Object.keys(load.case_properties);
		const advancedLoadBlock: EnvelopeCaseOperation["advancedLoadBlock"] =
			load === undefined
				? undefined
				: loadKeys.some((key) => !key.includes("/"))
					? "update"
					: loadKeys.length > 0 || load.close_condition.type !== "never"
						? "childless"
						: "omitted";
		const directTypes = directTargetTypes.get(operation.uuid);
		// Only a physical Save to Case block makes these assignments. Its
		// declared type and leaves are fixed before a shared entry supplies
		// another case or an answer becomes irrelevant.
		const savedBlock = authoredCaseChanges.has(operation.uuid);
		const {
			create: creates,
			implicitType,
			guardCaseType,
		} = generatedCaseTypes(
			committedOperation,
			form.type,
			savedBlock
				? (committedOperation.caseType ?? record.contentCaseType)
				: undefined,
			{
				producer,
				severalTypes: directTypes !== undefined,
				severalOwn,
				sharesClose:
					plannedPlacements.get("own-close")?.sharesWith === operation.uuid,
			},
		);
		// Skipping an earlier change can leave the linked case at its
		// original type. This affects which records can receive the write
		// without changing the type assignments printed in the block.
		const incoming = savedBlock
			? linkEffects.get(operation.uuid)?.incoming
			: undefined;
		const targetTypes = incoming
			? new Set([...(directTypes ?? []), ...incoming])
			: directTypes;
		const usesSavedNameRules = (value: Expression | undefined) => {
			if (value === undefined || savedBlock) return false;
			const fieldUuid = bareRead(value);
			const field = fieldUuid === undefined ? undefined : doc.fields[fieldUuid];
			return (
				field !== undefined &&
				(caseNameUsesSavedValidation(field) || caseNameUsesSavedRequired(field))
			);
		};
		const rename =
			operation.action === "own" && form.type !== "registration"
				? operation.name
				: operation.action === "create" || operation.action === "update"
					? operation.rename
					: undefined;
		// A rename can read the question itself or a trimmed sibling supplied
		// by another action. Follow the path chosen for this exact update.
		const renamePath =
			operation.rename === undefined
				? undefined
				: basicWorker && caseWire.kind === "basic"
					? caseWire.actions.usercase_update.update.name?.question_path
					: load?.case_properties.name?.question_path;
		let nativeRenameSource: EnvelopeCaseOperation["nativeRenameSource"];
		if (renamePath !== undefined) {
			generatedPaths ??= generatedNodePaths(doc, formUuid, null);
			nativeRenameSource =
				generatedPaths.get(renamePath)?.purpose === "trimmed"
					? "trimmed"
					: "answer";
		}
		const blankNameWrites = new Set(
			operation.writes?.flatMap(({ property, value, via }, index) =>
				property === "case_name" &&
				via !== undefined &&
				usesSavedNameRules(value)
					? [index]
					: [],
			),
		);
		const heldTextWrites = textHeldBesideNumberWriteIndexes(
			doc,
			formUuid,
			operation,
		);
		return {
			operation,
			guardConditions,
			...(blankNameWrites.size > 0 && {
				allowBlankNameWrites: blankNameWrites,
			}),
			...(heldTextWrites.size > 0 && {
				textHeldBesideNumberWrites: heldTextWrites,
			}),
			...(creates &&
				usesSavedNameRules(operation.name) && {
					allowBlankCreateName: true as const,
				}),
			...(usesSavedNameRules(rename) && {
				allowBlankRename: true as const,
			}),
			...(placement !== undefined && {
				physicalPlacement: placement,
			}),
			...(creates &&
				((placement?.kind === "basic" && operation.owner !== undefined) ||
					(placement?.kind === "advanced" &&
						advancedOpen.get(placement.tag)?.case_properties.owner_id !==
							undefined)) && { ownerInUpdate: true as const }),
			...(nativeRenameSource !== undefined && { nativeRenameSource }),
			...(nativeEntryLinkIds.size > 0 && { nativeEntryLinkIds }),
			...(advancedLoadBlock !== undefined && { advancedLoadBlock }),
			...(advancedWorkerLoad && { advancedWorkerLoad: true as const }),
			...(nativeUpdateAnswerLeaves && {
				nativeUpdateAnswerLeaves: true as const,
			}),
			...(guardCaseType !== undefined && { guardCaseType }),
			...(implicitType !== undefined && { implicitType }),
			...(savedBlock &&
				committedOperation.action !== "own" &&
				operation !== committedOperation && {
					savedOperation: committedOperation,
				}),
			...(operation.action === "own" && sharedLeaves),
			...(operation.action === "own" &&
				basicDirectAnswers.size > 0 && { basicDirectAnswers }),
			...(boundOperation.action === "own" &&
				(ownSaveToCase ||
					boundOperation.name !== undefined ||
					boundOperation.owner !== undefined ||
					boundOperation.writes?.some((write) => write.via === undefined)) && {
					declaresOwnUpdate: true as const,
				}),
			...(targetTypes !== undefined && { directTargetTypes: targetTypes }),
			expressionSnapshotTypes: {
				...(snapshot?.target !== undefined && { target: snapshot.target }),
				links: snapshot?.links ?? new Map<number, string>(),
			},
			captureLinkWrites: new Map(
				(operation.writes ?? []).flatMap((write, index) => {
					const capture = captureLinkSavedBy(doc, write.value);
					const answer = caseWriteValueField(write.value);
					return capture === undefined || answer === undefined
						? []
						: [
								[
									index,
									{
										capture,
										answer: answer.field,
										direct: answer.link,
										...(answer.link &&
											!savedBlock && {
												omitIfHidden: true as const,
											}),
										repeats: formFacts?.fields.get(capture)?.repeats ?? [],
									},
								] as const,
							];
				}),
			),
			...(viaCaseTypes.size > 0 && { viaCaseTypes }),
			...(calendarName !== undefined && { basicOwnNameDay: true as const }),
			...(dateOverwrite !== undefined &&
				(dateOverwrite.mayBeEmpty
					? { optionalDateRetypeProperty: dateOverwrite.property }
					: { requiredDateRetypeProperty: dateOverwrite.property })),
			...(parentUserCaseTypes && { parentUserCaseTypes }),
			...(operation.writes?.some(
				(write) => externalIdDayValue(operation, write) !== undefined,
			) && {
				basicExternalIdDay: true as const,
			}),
		};
	});

	const answers = mutation.operationAnswers ?? { root: [], repeats: [] };
	const ownConditions = [
		ownCase?.openCondition,
		ownCase?.closeCondition,
	].filter((condition): condition is Expression => condition !== undefined);
	const scheduledOperations = envelopeOperations.map(
		({ operation }) => operation,
	);
	const referencedByScope = new Map(
		[
			...new Set([
				undefined,
				...scheduledOperations.map((op) => op.forEach?.repeat),
			]),
		].map((repeat) => [
			repeat,
			operationFormFieldRefs(scheduledOperations, repeat, ownConditions),
		]),
	);
	// A filter can be the only reader of a Hidden Value inside a repeat.
	// Verify it in each candidate row without adding it to the origin's bag.
	const consumedFields = operationFormFieldRefs(
		scheduledOperations,
		"all",
		ownConditions,
	);
	const calculationRoots = caseCalculationRoots(doc, formUuid, consumedFields);
	const verifyOpeningCalculations = args.opening !== undefined;
	const { scopes, scopeOrder, effectOrder } = caseOperationAnswerScopes(
		doc,
		formUuid,
		answers,
		scheduledOperations,
		referencedByScope,
		appendedRoot,
		new Map(
			envelopeOperations.flatMap(({ operation, physicalPlacement }) =>
				physicalPlacement === undefined
					? []
					: [[operation.uuid, physicalPlacement] as const],
			),
		),
		calculationRoots,
		verifyOpeningCalculations && !args.serverEvaluatedAnswers
			? yield {
					doc,
					formUuid,
					entryUuid,
					entryKey: mutation.entryKey,
					answers,
					calculationRoots,
					opening: args.opening,
					searchFrames: args.searchFrames,
					device: args.device,
					...(mutation.locationFix !== undefined && {
						locationFix: mutation.locationFix,
					}),
					identity: args.identity,
					viewerTimeZone: args.viewerTimeZone,
				}
			: undefined,
		verifyOpeningCalculations,
		args.serverEvaluatedAnswers,
	);

	/* The same staleness one level finer. A peer can add a FIELD an operation
	 * reads without adding a repeat, so the scope arrives and its iterations
	 * simply lack that answer. That reference reaches `compileBoundRef`, which
	 * has no fallback for a form field — deliberately, since a blank would
	 * change a predicate's truth value — and throws a developer-voiced
	 * invariant naming `ctx.bindings`. With no arm in `mapSubmitFormError`
	 * that text becomes the WORKER's submission error and fires a Sentry
	 * alert, for what is an ordinary multiplayer race.
	 *
	 * Checked per scope against the iterations that will actually compile: a
	 * field inside a repeat the worker left empty is never read, so requiring
	 * it would reject an honest submission. */
	const missingFieldScopes = scopes.filter((scope) => {
		if (scope.iterations.length === 0) return false;
		const referenced = referencedByScope.get(
			"repeat" in scope ? scope.repeat : undefined,
		);
		return scope.iterations.some((iteration) =>
			[...(referenced ?? [])].some(
				(fieldUuid) => !iteration.formFields.has(fieldUuid),
			),
		);
	});
	if (missingFieldScopes.length > 0) {
		throw new CaptureSubmissionRejectedError(
			"The submitted form is missing an answer its committed case operations read. Reload the form and submit again.",
		);
	}

	const session = previewSessionValues(args.identity, args.device);
	const sessionContext = new Map<string, string>();
	for (const [field, value] of Object.entries(session.context)) {
		if (value !== undefined) sessionContext.set(field, value);
	}
	const sharing = formSharingPlan(doc, formUuid);
	const group = args.workerGroups?.[0];
	if (sharing && (!group || args.workerGroups?.length !== 1))
		throw new CaptureSubmissionRejectedError(
			"This form needs one group to own its new cases. You can check this worker's groups and places, then open it again.",
		);
	const calculations = new Map<Uuid, Expression>();
	for (const [id, field] of formFacts?.fields ?? []) {
		if (field.hiddenValueSource !== "calculate") continue;
		const calc = doc.fields[id];
		if (calc?.kind === "hidden" && calc.calculate)
			calculations.set(
				id,
				bindProgramChoices(calc.calculate, expressionFacts(doc).options),
			);
	}
	const startedAt = args.opening?.startedAt ?? args.testOpening?.startedAt;
	const openingDatums = args.opening?.datums ?? args.testOpening?.datums;
	const openingCreateIds =
		args.opening?.caseCreateIds ?? args.testOpening?.createIds;
	return {
		...ordinaryStructure,
		program: {
			formUuid,
			...(startedAt !== undefined && { formStartedAt: startedAt }),
			operations: envelopeOperations,
			...(advancedUpdateSources.size > 0 && { advancedUpdateSources }),
			...(ownCase === undefined ? {} : { ownCase }),
			...(entryCaseKeys.size > 0 && { entryCaseKeys }),
			...(formFacts !== undefined &&
				needsDevicePrimaryTree(doc, formFacts) && {
					derivesSelectedCaseIds: true as const,
				}),
			...(sharing &&
				group && {
					groupDefaults: {
						owner: group.id,
						operations: sharing.groupDefaultOwners,
						revisions: args.workerScopeRevision,
					},
				}),
			...(openingCreateIds && {
				openingCreateIds: new Map(
					Object.entries(openingCreateIds).map(([uuid, id]) => [
						asUuid(uuid),
						id,
					]),
				),
			}),
			...(suppliedCaseIds.size > 0 && { suppliedCaseIds }),
			scopes,
			...(formFacts && {
				formNodeGraph: formNodeProjection(doc, formFacts, { surface: "wire" })
					.graph,
			}),
			...(scopeOrder && { scopeOrder }),
			...(effectOrder && { effectOrder }),
			...(mutation.kind === "followup" || mutation.kind === "close"
				? { sessionCaseIds: mutation.caseIds }
				: {}),
			caseTypeSchemas,
			organizationLevels: organizationLevelsOf(doc),
			...(args.workerPlaceIds === undefined
				? {}
				: { workerPlaceIds: args.workerPlaceIds }),
			formFieldCalculations: calculations,
			formFieldTypes: new Map(
				[...(formFacts?.fields ?? [])].map(([uuid, field]) => [
					uuid,
					field.type,
				]),
			),
			formFieldKinds: new Map(
				[...(formFacts?.fields ?? [])].map(([uuid, field]) => [
					uuid,
					field.kind,
				]),
			),
			dayNumberEpoch: previewPlatformRules(args.device.platform).dayNumberEpoch,
			formFieldHeld: new Map(
				[...(formFacts?.fields ?? [])].flatMap(([uuid, field]) =>
					typeof field.held === "string" && field.held !== "sequence"
						? [[uuid, field.held] as const]
						: [],
				),
			),
			...(openingDatums && {
				entryDatums: new Map(Object.entries(openingDatums)),
			}),
			...(openingReads && { openingReads }),
			sessionUser: new Map(Object.entries(session.user)),
			sessionUserAbsent: { readsBlank: PREVIEW_UNKNOWN_WORKER_KEYS },
			userPropertySlugs: new Map(Object.entries(session.userPropertySlugs)),
			sessionContext,
			...(args.viewerTimeZone === undefined
				? {}
				: { viewerTimeZone: args.viewerTimeZone }),
		},
	};
}

/**
 * The selection the committed form admits for the client's selected ids:
 * none on a registration or a survey, and on a follow-up or close form the
 * ids under the module's selection contract, which the envelope checks
 * before any effect.
 */
function committedSelection(
	form: Form,
	record: ReturnType<typeof formEntryRecord>,
	mutation: SubmissionMutation,
	openingRows?: readonly { case_id: string; case_type: string }[],
): OrdinarySubmissionAction {
	if (form.type === "survey") return { kind: "none" };
	if (form.type === "registration") return { kind: "registration" };
	const { caseType, menu } = record;
	if (
		!record.requiresCase &&
		(mutation.kind === "followup" || mutation.kind === "close") &&
		mutation.caseIds.length === 0
	)
		return { kind: "none" };
	if (
		(mutation.kind !== "followup" && mutation.kind !== "close") ||
		caseType === undefined
	) {
		throw new CaptureSubmissionRejectedError(
			"The submitted form no longer matches its menu. Reload the form and submit again.",
		);
	}
	const selectedIds = new Set(mutation.caseIds);
	return {
		kind: form.type,
		caseIds: mutation.caseIds,
		...(openingRows && {
			openedRecordTypes: new Map(
				openingRows
					.filter((row) => selectedIds.has(row.case_id))
					.map((row) => [row.case_id, row.case_type]),
			),
		}),
		caseType,
		additionalCaseTypes: menu?.caseListConfig?.additionalCaseTypes,
		selection:
			caseSelectionCardinality(menu ?? {}) === "multiple"
				? {
						kind: "multiple",
						maximum: caseSelectionMaximum(menu ?? {}),
					}
				: { kind: "single", maximum: 1 },
	};
}

/** For each write with a `via`, by its index, the case type the catalog
 * says its index chain reaches from the operation's own type. */
function viaDestinationTypes(
	operation: CaseOperation,
	originCaseType: string | undefined,
	caseTypes: readonly CaseType[],
): ReadonlyMap<number, string> {
	const types = new Map<number, string>();
	for (const [index, write] of (operation.writes ?? []).entries()) {
		if (write.via === undefined || write.fromLinkedRecord) continue;
		const reached = resolveRelationDestination(
			{ kind: "ancestor", via: write.via },
			originCaseType,
			caseTypes,
		);
		// The validator refuses a chain the catalog does not resolve
		// (`CASE_WRITE_VIA_INVALID`, reason `unresolved`).
		if (reached.ok) types.set(index, reached.caseType);
	}
	return types;
}

/**
 * The creates the committed entry's session names, by operation uuid, with
 * the key of the datum holding each one's id: every create the form's wire
 * plan gives a session datum (`casePlacementPlan.ts::planFormCaseWire`'s
 * `datums`), whatever its placement. That is a registration's own case
 * (`new-case`), each basic subcase outside a repeat, and each open action
 * outside a repeat of a form its menu emits advanced (`new-child-case:<type>`
 * for the first of a type, `new-child-case:<type>:<i>` for a later one,
 * `entryNewCaseKeyNumbering`). The keys are numbered in the plan's order,
 * which is the entry's (`entryCreatedCaseKeys`); a key the entry does not
 * hold names nothing, so its create keeps a fresh id. So does a create a
 * several-case form makes once per selected case: one id cannot name each.
 */
function entryNamedCreates(
	doc: BlueprintDoc,
	formUuid: Uuid,
): ReadonlyMap<Uuid, string> {
	const keys = new Set(entryCreatedCaseKeys(doc, formUuid));
	const named = new Map<Uuid, string>();
	const owningModule = owningModuleForForm(doc, formUuid);
	const several =
		owningModule !== undefined &&
		caseSelectionCardinality(owningModule) === "multiple";
	const operations = new Map(
		(doc.forms[formUuid]?.caseOperations ?? []).map((operation) => [
			operation.uuid,
			operation,
		]),
	);
	const newCaseKey = entryNewCaseKeyNumbering();
	for (const datum of planFormCaseWire(doc, formUuid, { captures: true })
		.datums) {
		if (datum.ref.kind !== "new-case" && datum.ref.kind !== "new-child-case")
			continue;
		const key = newCaseKey(datum.ref);
		const operation = operations.get(datum.operationUuid);
		if (
			several &&
			operation !== undefined &&
			caseOperationRunsPerSelectedCase(operation)
		)
			continue;
		if (keys.has(key)) named.set(datum.operationUuid, key);
	}
	return named;
}

/** The module owning `formUuid`, walked off the committed doc. */
function owningModuleForForm(
	doc: BlueprintDoc,
	formUuid: Uuid,
): Module | undefined {
	for (const moduleUuid of doc.moduleOrder) {
		if (doc.formOrder[moduleUuid]?.includes(formUuid)) {
			return doc.modules[moduleUuid];
		}
	}
	return undefined;
}

export function submissionEnvelopeArgs(
	mutation: SubmissionMutation,
	appId: string,
	built: BuiltSubmissionOperations,
): ApplySubmissionArgs {
	if (built.submissionReceipt === undefined) {
		throw new Error(
			compilerBugMessage({
				where: "preview.caseDataBindingHelpers.submissionEnvelopeArgs",
				invariant:
					"an atomic submission envelope was built without its durable receipt claim",
				detail:
					"Every form entry, including a text-only survey, must be derived through `buildSubmissionOperationProgram` before it reaches the case store.",
			}),
		);
	}
	const operations =
		built.program === undefined ? {} : { operations: built.program };
	const captureIntent =
		built.captureIntent === undefined
			? {}
			: { captureIntent: built.captureIntent };
	const submissionReceipt = { submissionReceipt: built.submissionReceipt };
	const rejectFormTypeMismatch = (): never => {
		throw new CaptureSubmissionRejectedError(
			`The submitted form says it is ${mutation.kind}, but its committed submission program is ${built.ordinaryFormType}. Reload the form and submit again.`,
		);
	};
	if (mutation.kind !== built.ordinaryFormType) rejectFormTypeMismatch();
	return {
		appId,
		...(built.submissionLocation !== undefined && {
			submissionLocation: built.submissionLocation,
		}),
		ordinary: built.ordinaryAction,
		...(built.selectionOpening && { selectionOpening: built.selectionOpening }),
		...operations,
		...submissionReceipt,
		...captureIntent,
		...(built.connect === undefined ? {} : { connect: built.connect }),
	};
}

/**
 * Self-heal a case-store call defeated by a `case_type_schemas` row that
 * no longer mirrors the app's PERSISTED blueprint: re-materialize the
 * blueprint's schemas and run the call once more. Two recoverable shapes:
 *
 *   - `SchemaNotSyncedError` — the row is MISSING. A blueprint writer's
 *     case-store sync never landed (canonical producer: a transient
 *     Postgres failure at an edit run's drain-end materialize — the chat
 *     surface's saves persist only the blueprint doc, so nothing
 *     re-attempts the case-store sync until a case-type-touching commit
 *     happens to run the cross-store saga). Always a sync gap, so always healed.
 *   - `CasePropertiesValidationError` whose failures include an
 *     `additionalProperty` — the row is PRESENT but STALE, built from an
 *     older catalog, and rejected a property added since it last synced.
 *     This is the failure behind "Generated sample data … must NOT have
 *     additional properties": the generator derives its rows from the
 *     live catalog while validation runs against the stale row. ONLY this
 *     drift signature is healed — a type / format / enum failure carries
 *     no `additionalProperty` and is treated as genuine invalid data, so
 *     it surfaces immediately WITHOUT a Postgres read + re-materialize.
 *     (Genuine bad data that happens to be an extra-property write — not
 *     drift — re-fails the retry against the unchanged schema and surfaces
 *     honestly; never masked.)
 *
 * The heal re-materializes the WHOLE persisted blueprint, not just the
 * one failing type: a single partial materialize-failure can leave
 * several types missing/stale, and a multi-type write (a registration
 * creating children of several case types) only recovers in one pass if
 * every stale type is re-synced together. Because the heal now fires only
 * on a rare genuine missing/drift event (the drift gate above), the
 * redundant idempotent UPSERTs for already-synced types are not on any
 * hot path.
 *
 * Limitation: the heal can only fix drift that the PERSISTED blueprint
 * reflects. If the same failure that left the row stale ALSO left
 * the persisted blueprint stale (or an in-session edit isn't persisted yet), the
 * re-materialize regenerates the same schema and the retry surfaces the
 * error — correct, since the schema must mirror what is stored.
 *
 * `run` MUST be a single store operation, never a multi-call dispatch —
 * the granularity is the retry-safety argument. Each store method is
 * atomic (one statement or one Postgres transaction) and throws BOTH of
 * these errors before its own transaction commits (validator acquisition
 * and JSON Schema validation precede the writes, and a throw rolls the
 * transaction back), so the operation that threw is by definition the
 * one that didn't land and re-running just it is idempotent. That
 * includes `applySubmission`: the whole submission is ONE transaction,
 * so its heal retry re-runs the whole envelope with nothing partial
 * persisted. Production code reaches this through
 * `schemaHealingCaseStore`, which holds that granularity by
 * construction.
 *
 * One retry only: a second failure (or a heal that itself fails —
 * Postgres still down, app gone) rethrows the ORIGINAL error so the
 * action's typed `schema-not-synced` / `validation-failure` arm stays
 * the honest backstop.
 */
export async function withSchemaHeal<T>(
	args: { appId: string },
	run: () => Promise<T>,
): Promise<T> {
	try {
		return await run();
	} catch (err) {
		// Heal only a row that doesn't mirror the persisted blueprint:
		// a MISSING row (always a sync gap), or a STALE row that rejected
		// a newly-added property (`additionalProperty` set — schema
		// drift). A type/format/enum validation failure carries no
		// `additionalProperty` and is genuine invalid data — surface it
		// immediately rather than pay a Postgres read + re-materialize.
		const isMissingRow = err instanceof SchemaNotSyncedError;
		const isStaleRowDrift =
			err instanceof CasePropertiesValidationError &&
			err.failures.some((f) => f.additionalProperty !== undefined);
		if (!isMissingRow && !isStaleRowDrift) {
			throw err;
		}
		try {
			const app = await loadApp(args.appId);
			// No owner/membership re-check here: the Server Action that built
			// this healing store already gated Project membership
			// (`resolveAppScope`), and the re-materialize is app-scoped SCHEMA
			// sync (`case_type_schemas` + indexes, no tenant data), so it
			// exposes nothing even if reached. Absent app → rethrow.
			if (!app) throw err;
			// `syncedSeq` = `mutation_seq` off the SAME snapshot as the blueprint
			// (never a fresh read) so the two never diverge — the seq the heal
			// records must match exactly what it materialized, or the monotone
			// `synced_seq` gate would pair a later seq with an earlier schema.
			await materializeCaseStoreSchemas({
				appId: args.appId,
				blueprint: hydratePersistedBlueprint(app.blueprint),
				syncedSeq: app.mutation_seq,
			});
		} catch (healErr) {
			log.error("[caseDataBinding] schema heal failed", healErr, {
				appId: args.appId,
			});
			throw err;
		}
		return await run();
	}
}

export async function gatedCaseStore(
	appId: string,
	identity: ResolvedPreviewIdentity,
	required: AppCapability,
): Promise<CaseStore> {
	return (await gatedCaseStoreWithScope(appId, identity, required)).store;
}

/**
 * `gatedCaseStore` plus the resolved Project scope — for actions that
 * additionally read Project-scoped lookup definitions with the SAME
 * membership authorization the store resolution proved.
 */
export async function gatedCaseStoreWithScope(
	appId: string,
	identity: ResolvedPreviewIdentity,
	required: AppCapability,
): Promise<{
	store: CaseStore;
	scope: PreviewLookupScope;
	projectId: string;
	role: string;
}> {
	// `actorUserId` — never `ownerId`. The owner may be a persona, which is
	// authored blueprint content; keying membership on it would let an app
	// choose whose data a request reads. The persona reaches the store only
	// as the CommCare worker whose `owner_id` new rows carry.
	const { projectId, role } = await resolveAppScope(
		appId,
		identity.actorUserId,
		required,
	);
	return {
		store: schemaHealingCaseStore(
			await withProjectContext(
				projectId,
				identity.actorUserId,
				identity.ownerId,
			),
			{ appId },
		),
		scope: { projectId, actorId: identity.actorUserId, role },
		projectId,
		role,
	};
}

/**
 * Rows-free lookup definition types for the SQL compiler, from one
 * Project-scoped snapshot. Missing/foreign ids are silently absent —
 * the compiler's `requireLookupColumnType` invariant owns the loud
 * failure if a carrier then compiles against a gap.
 */
/**
 * Fixture data (definitions + complete ordered rows) for the lookup
 * tables the scalar-evaluated expressions reference in one revision — the fold input
 * for the excluded-owner value, which resolves server-side rather
 * than compiling to SQL. `undefined` when the expression is absent or
 * carrier-free, so the common path loads nothing.
 */
export async function loadExpressionLookupData(
	scope: PreviewLookupScope,
	expressions: readonly (Expression | undefined)[],
): Promise<PreviewLookupData | undefined> {
	const tableIds = collectConfigLookupTableIds(
		undefined,
		expressions.filter(
			(expression): expression is Expression => expression !== undefined,
		),
	);
	if (tableIds.length === 0) return undefined;
	return previewLookupData(await readPreviewLookup(scope, tableIds));
}

export async function loadLookupTableSchemas(
	scope: PreviewLookupScope,
	tableIds: readonly LookupTableId[],
): Promise<LookupTableSchemas | undefined> {
	return (await loadLookupDefinitionsFor(scope, tableIds))?.schemas;
}

/** The rows-free definitions of the tables a read names: their column types
 * for the compiler, and their wire naming, which types a search clause's
 * lookup reads as the browser's evaluation typed them. */
export async function loadLookupDefinitionsFor(
	scope: PreviewLookupScope,
	tableIds: readonly LookupTableId[],
): Promise<
	| { readonly schemas: LookupTableSchemas; readonly naming: LookupWireNaming }
	| undefined
> {
	if (tableIds.length === 0) return undefined;
	const snapshot = await readPreviewLookup(scope, tableIds);
	return {
		schemas: workerLookupSchemas(scope.projectId, snapshot),
		naming: lookupWireNaming(snapshot.definitions),
	};
}

/**
 * A `CaseStore` whose every operation self-heals a missing OR stale
 * `case_type_schemas` row via {@link withSchemaHeal} — the heal lives at
 * the INDIVIDUAL store call. Each store operation is atomic (one
 * statement or one Postgres transaction) and throws the heal's signals
 * before its own write commits, so retrying just the operation that
 * threw is idempotent. `applySubmission` is one such operation at the
 * ENVELOPE boundary: the whole submission lands in a single
 * transaction, so a heal retry re-runs the whole envelope safely —
 * nothing partial persisted.
 *
 * `applySchemaChange` delegates un-healed: it is the
 * schema-row writers themselves (`applySchemaChange` IS the heal's
 * remedy), so a self-heal there would recurse the remedy into itself.
 *
 * Typed as a full `CaseStore` so a new store method fails compilation
 * here until someone decides which side of the heal it belongs on.
 */
export function schemaHealingCaseStore(
	store: CaseStore,
	args: { appId: string },
): CaseStore {
	const heal = <T>(run: () => Promise<T>): Promise<T> =>
		withSchemaHeal(args, run);
	const createPreviewSelection = store.createPreviewSelection?.bind(store);
	const readWorkerRecord = store.readWorkerRecord?.bind(store);
	const syncWorkerProfile = store.syncWorkerProfile?.bind(store);
	const queryAndroidCalloutMatches =
		store.queryAndroidCalloutMatches?.bind(store);
	return {
		query: (a) => heal(() => store.query(a)),
		readDetailCaseRows: (a) => heal(() => store.readDetailCaseRows(a)),
		readDetailFixtureRows: (a) => heal(() => store.readDetailFixtureRows(a)),
		...(queryAndroidCalloutMatches && {
			queryAndroidCalloutMatches: (
				...input: Parameters<typeof queryAndroidCalloutMatches>
			) => heal(() => queryAndroidCalloutMatches(...input)),
		}),
		readFlatCloseSelection: (a) => heal(() => store.readFlatCloseSelection(a)),
		...(createPreviewSelection && {
			createPreviewSelection: (
				...input: Parameters<typeof createPreviewSelection>
			) => heal(() => createPreviewSelection(...input)),
		}),
		queryAutomaticSelection: (...args) =>
			heal(() => store.queryAutomaticSelection(...args)),
		// The restore and its device order do not consult case-type schemas.
		// They cannot raise the missing/stale signals the wrapper remedies.
		holdsDeviceCases: (a) => store.holdsDeviceCases(a),
		readHeldDeviceCaseIds: (a) => store.readHeldDeviceCaseIds(a),
		readDeviceCaseDatabase: (a) => store.readDeviceCaseDatabase(a),
		readCaseDatabasePatch: (a) => store.readCaseDatabasePatch(a),
		readPhysicalCaseLinks: (a) => store.readPhysicalCaseLinks(a),
		...(readWorkerRecord && { readWorkerRecord }),
		...(syncWorkerProfile && {
			syncWorkerProfile: (a) => heal(() => syncWorkerProfile(a)),
		}),
		readSearchResultInstance: (a) =>
			heal(() => store.readSearchResultInstance(a)),
		readEndpointCaseFixture: (a) =>
			heal(() => store.readEndpointCaseFixture(a)),
		querySearchResults: (...args) =>
			heal(() => store.querySearchResults(...args)),
		readSubmittedCaseDatabaseJournal: (a) =>
			store.readSubmittedCaseDatabaseJournal(a),
		readSubmittedCaseDatabasePatch: (a) =>
			store.readSubmittedCaseDatabasePatch(a),
		queryGrouped: (a) => heal(() => store.queryGrouped(a)),
		count: (a) => heal(() => store.count(a)),
		insert: (a) => heal(() => store.insert(a)),
		applySubmission: (a) => heal(() => store.applySubmission(a)),
		update: (a) => heal(() => store.update(a)),
		close: (a) => heal(() => store.close(a)),
		traverse: (a) => heal(() => store.traverse(a)),
		applySchemaChange: (a) => store.applySchemaChange(a),
		// Un-healed: a read-only preview over raw rows — its cast checks
		// value shape against the DESTINATION type, never the stored
		// schema row, so the heal's missing/stale-schema signal can't
		// arise here.
		conversionImpact: (a) => store.conversionImpact(a),
		// Un-healed like the schema writers above: it validates nothing
		// (migrations are the trusted writer layer), so the heal's
		// missing/stale-schema remedy has nothing to catch here.
		unparkValues: (a) => store.unparkValues(a),
		// Un-healed for the same reason: the restore verdicts and the
		// restore writes gate on conformance against the STORED schema
		// row (answering "blocked"/false on an absent one), and the
		// dismiss toggle touches only the park table — none of the
		// three can throw the heal's missing/stale-schema signal.
		listParkedValues: (a) => store.listParkedValues(a),
		restoreParkedValues: (a) => store.restoreParkedValues(a),
		setParkedValuesDismissed: (a) => store.setParkedValuesDismissed(a),
		// Healed: the replacement flows through the standard validated
		// `update`, whose per-case-type validator acquisition is exactly
		// what a missing/stale schema row makes throw.
		replaceParkedValue: (a) => heal(() => store.replaceParkedValue(a)),
		generateSampleData: (a) => heal(() => store.generateSampleData(a)),
		resetSampleData: (a) => heal(() => store.resetSampleData(a)),
		// Healed: a claim writes a `commcare-case-claim` row, whose schema row
		// an app born before the claim type existed may still lack. The claim
		// is one transaction, so retrying it after the heal is idempotent.
		claimCases: (a) => heal(() => store.claimCases(a)),
		// Un-healed: releasing sets only the lifecycle columns and treats a
		// missing claim schema row as no claims to release, and counting reads
		// columns, so neither can throw the heal's missing/stale-schema signal.
		releaseClaims: (a) => store.releaseClaims(a),
		countClaims: (a) => store.countClaims(a),
	};
}
