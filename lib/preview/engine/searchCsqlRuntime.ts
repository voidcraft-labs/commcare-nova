// lib/preview/engine/searchCsqlRuntime.ts
//
// What Core works out on the device before a search's `_xpath_query` reaches
// HQ, and the fold that applies it (`lib/commcare/csql/fold.ts`).
//
// Browser side, `evaluateSearchCsqlRuntime` composes the module's search
// clauses as the export does (each in its own slot's context, each case
// chosen before the module's case list step printed under the id the step
// holds), and evaluates, with Preview's XPath evaluator over the Search
// screen's world (the answers, the session with the datums supplied before
// the list, the device's cases, the lookup tables and places), each runtime
// segment's value, each runtime choice's condition and each row's
// obligations. The results cross to the Results Server Action as plain
// objects, never a `Map`, so the call stays a JSON body.
//
// Server side, `foldSearchCsql` folds each row with them
// (`lib/commcare/csql/fold.ts::foldCsqlRuntime`), so the case store compiles
// only what HQ itself reads and no runtime leaf reaches Postgres.
//
// The rows are the case list filter's and the advanced inputs' predicates.
// A simple input's answer reaches the store as the literal it is
// (`runtimeBindings.ts::composeRuntimeFilter`), so no device value of it is
// left to fold.

import { emitCsqlTree } from "@/lib/commcare/csql/emitter";
import {
	type CsqlRuntimeValues,
	csqlRuntimeRow,
	foldCsqlRuntime,
	InvalidSearchCountError,
	InvalidSearchJsonError,
} from "@/lib/commcare/csql/fold";
import {
	dedupeRuntimeRejections,
	isSilentRuntimeCsqlRejection,
	type RuntimeCsqlRejection,
} from "@/lib/commcare/csql/segment";
import type { CsqlNode } from "@/lib/commcare/csql/tree";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import { caseListStepDatumId } from "@/lib/commcare/formLinkProjection";
import {
	identityLookupWireNaming,
	LOOKUP_FIXTURE_ID_PREFIX,
	type LookupWireNaming,
} from "@/lib/commcare/lookup/naming";
import {
	emitSearchFilterValue,
	searchRequestKey,
} from "@/lib/commcare/suite/case-search/nativeFilters";
import { getAdvancedArmPredicates } from "@/lib/commcare/suite/case-search/searchPrompts";
import {
	type ComposedXPathQuery,
	composeXPathQueryClauses,
	emitXPathQueryClauses,
	type XPathQueryClause,
} from "@/lib/commcare/suite/case-search/xpathQuery";
import type { SearchInputInstanceId } from "@/lib/commcare/xpath/wire/fromExpression";
import { STANDALONE_SEARCH_INPUT_INSTANCE_ID } from "@/lib/commcare/xpath/wire/instances";
import {
	serializeWire,
	wireChildren,
} from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	type BlueprintDoc,
	type CaseListConfig,
	isOrdinaryCaseSearchConfig,
	type Module,
	materializableCaseTypes,
	type SearchInputDef,
	type SearchRuntimeValidationKind,
	searchRuntimeValidationKinds,
	type Uuid,
} from "@/lib/domain";
import { expressionChildren } from "@/lib/domain/expression/children";
import { readChosenCaseProperty } from "@/lib/domain/expression/chosenCase";
import {
	csqlPositionAt,
	csqlPositionKey,
	csqlPositions,
	csqlRuntimeRoots,
} from "@/lib/domain/expression/csqlPositions";
import {
	isValidWrittenHqGeopoint,
	parseWrittenHqSearchRadius,
} from "@/lib/domain/expression/geopoint";
import {
	type AstMapHooks,
	mapExpressionAst,
} from "@/lib/domain/expression/mapAst";
import {
	asTemporalType,
	type TemporalType,
} from "@/lib/domain/expression/temporalType";
import { scalarDataType, typeOf } from "@/lib/domain/expression/typeChecker";
import type { Expression, Term } from "@/lib/domain/expression/types";
import {
	expressionReferencesAnySearchInput,
	walkExpressionNodes,
} from "@/lib/domain/expression/walk";
import { searchConditionOf } from "@/lib/domain/searchConditions";
import { canonicalJsonText } from "@/lib/utils/canonicalJsonText";
import { toBoolean, xpathToString } from "../xpath/coerce";
import { evaluate } from "../xpath/evaluator";
import { PreviewXPathRuntimeError } from "../xpath/runtimeError";
import type { XPathInstance } from "../xpath/runtimeValues";
import {
	dayNumberEpochOf,
	type EvalContext,
	type XPathValue,
} from "../xpath/types";
import { previewDataRefusalOf } from "./dataRefusal";
import { expressionReadsCaseDatabase } from "./expressionCaseReads";
import type { PreviewSearchSessionValues } from "./identity";
import {
	expressionLookupsCovered,
	type PreviewLookupData,
} from "./lookupEvaluation";
import {
	type SearchInputValues,
	searchInputInstanceValues,
} from "./runtimeBindings";
import type { SearchScreenXPath } from "./searchExpressionEvaluation";
import { searchPatternHandler } from "./searchPattern";
import {
	type CaseDatabaseSnapshot,
	caseDatabaseXPathInstance,
	locationsXPathInstance,
	searchScreenXPathInstances,
	workerGroupsXPathInstance,
} from "./xpathInstances";

/**
 * A search's runtime values on the wire. Keys are `<row>:<segment key>`,
 * the row its index among the composed clauses and the segment key the
 * emitter's (`csqlPositionKey` of the checker path). A row's obligations
 * are its own choice of `match-none()`, keyed by the row alone (`<row>`).
 * `refusal` is the kind of a row's obligation that holds first (the device
 * evaluates no later one), when it has no prompt to blame and a message for
 * the worker: the Web Apps Results read shows its message
 * (`searchRuntimeGlobalValidationMessage`), as it does for one the server
 * judges itself. Android sends the row as `match-none()`. `unevaluated` says
 * Preview's evaluator could not work out what the device sends for some row
 * (a function only the XPath worker's Java engine runs), so the Results read
 * refuses the search rather than answer it without that row.
 */
export interface SearchCsqlRuntimeWire {
	readonly filterValues?: Readonly<Record<string, string>>;
	readonly segments: Readonly<Record<string, string>>;
	readonly choices: Readonly<Record<string, boolean>>;
	readonly refusal?: SearchRuntimeValidationKind;
	readonly unevaluated?: true;
	/** A piece read an instance holding nothing the device has (a worker-data
	 *  key the worker lacks, the place of a worker assigned nowhere): Core
	 *  refuses the read as it sends the request, so the search stops on a
	 *  phone, and the Results read shows that refusal (`dataRefusal.ts`). */
	readonly dataRefusal?: { readonly instanceId: string };
}

/** The Results read's answer to a search Preview could not work out. */
export const SEARCH_CSQL_UNEVALUATED_MESSAGE =
	"Preview can't work out a value this search builds on the device, so it can't show what the search finds. On a device or in Web Apps, the search runs as built.";

/** What the device holds while it builds the search request. */
export interface SearchCsqlWorld {
	readonly doc: BlueprintDoc;
	readonly moduleUuid: Uuid;
	readonly caseListConfig: CaseListConfig;
	/** Every value the search carries, hidden inputs' included. */
	readonly answers: SearchInputValues;
	/** The endpoint's first case fixture sends only its own query keys. */
	readonly queryFilterKeys?: ReadonlySet<Uuid>;
	readonly session: PreviewSearchSessionValues;
	/** The datums supplied before the module's case list step. */
	readonly sessionData?: Readonly<Record<string, string>>;
	readonly caseDatabase: CaseDatabaseSnapshot | null;
	readonly lookup?: PreviewLookupData;
}

function rowKey(row: number, key?: string): string {
	return key === undefined ? `${row}` : `${row}:${key}`;
}

/** The filter and advanced inputs, plus the simple inputs' generated rows
 * when their wrappers can reach HQ despite a failing prompt check. */
function searchCsqlClauses(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	caseListConfig: CaseListConfig,
	lookupNaming: LookupWireNaming | undefined,
	includeDerived: boolean,
): readonly XPathQueryClause[] | undefined {
	return composeXPathQueryClauses(
		caseListConfig,
		includeDerived ? doc.modules[moduleUuid]?.caseType : undefined,
		moduleExpressionContexts(doc, moduleUuid, lookupNaming),
	);
}

/**
 * What a search's device values are worked out from: each Search filter value
 * and each `_xpath_query` row, as authored and as emitted for the device, and
 * the worker's own values the device reads them over (`session`'s worker
 * properties and record, which the app's personas define). Two documents with
 * the same text here give the same device values for the same device cases,
 * so a standing Search run again for an edited app may carry the values the
 * worker searched with exactly when this text is unchanged
 * (`standingSearchRunAgain.ts`). The values are keyed by row position and
 * filter identity, and the server folds whatever sits at a position into the
 * edited row, so any other edit must have the worker search again. Lookup
 * naming spells instance ids alone, so it is left out.
 */
export function searchDeviceValuesSource(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	session: PreviewSearchSessionValues,
): string {
	const caseListConfig = doc.modules[moduleUuid]?.caseListConfig;
	const emitted = (emit: () => unknown): unknown => {
		try {
			return emit();
		} catch {
			return null;
		}
	};
	const worker = {
		user: session.user,
		userPropertySlugs: session.userPropertySlugs,
		usercase: session.usercase ?? null,
		dayNumberEpoch: session.dayNumberEpoch ?? null,
	};
	if (caseListConfig === undefined)
		return canonicalJsonText({ filters: [], rows: [], worker });
	const searchInputInstanceId =
		STANDALONE_SEARCH_INPUT_INSTANCE_ID as SearchInputInstanceId;
	const datumId = caseListStepDatumId(doc, moduleUuid);
	const contexts = moduleExpressionContexts(doc, moduleUuid);
	return canonicalJsonText({
		filters: (caseListConfig.searchFilters ?? []).flatMap((filter) =>
			"value" in filter
				? [
						{
							uuid: filter.uuid,
							value: filter.value,
							wire: emitted(() =>
								emitSearchFilterValue(
									filter.value,
									filter.uuid,
									contexts,
									searchInputInstanceId,
									undefined,
									datumId,
								),
							),
						},
					]
				: [],
		),
		rows: (
			searchCsqlClauses(
				doc,
				moduleUuid,
				caseListConfig,
				undefined,
				session.searchFieldChecks === false,
			) ?? []
		).map((clause) => ({
			expression: clause.expression,
			tree: emitted(() =>
				emitCsqlTree(clause.expression, {
					types: clause.context,
					bindings: { searchInputInstanceId, datumId },
				}),
			),
		})),
		worker,
	});
}

/** Each case list config's answer, by the config's identity: an edit
 * elsewhere in the app leaves every module's config object as it was, so
 * the app-wide requirements walk reads each config once. */
const configReadsCaseDatabase = new WeakMap<CaseListConfig, boolean>();

/**
 * Whether a search's rows hold a runtime piece that reads the device's case
 * snapshot (`expressionCaseReads.ts::expressionReadsCaseDatabase`): its cases,
 * a chosen case's properties, the worker's record. The rows are the filter's
 * and the advanced inputs': a simple input's derived row reads its answer
 * alone. No search row reads a repeat's row (that is a form's), so the
 * answer depends on the config alone and is kept by its identity.
 */
export function searchCsqlReadsCaseDatabase(
	caseListConfig: CaseListConfig,
): boolean {
	const known = configReadsCaseDatabase.get(caseListConfig);
	if (known !== undefined) return known;
	const condition = searchConditionOf(caseListConfig);
	const rows = [
		...(condition === undefined ? [] : [condition]),
		...getAdvancedArmPredicates(caseListConfig.searchInputs).map(
			(entry) => entry.predicate,
		),
	];
	const reads = rows.some((row) =>
		csqlRuntimeRoots(row).some((root) =>
			expressionReadsCaseDatabase(root.node),
		),
	);
	configReadsCaseDatabase.set(caseListConfig, reads);
	return reads;
}

/**
 * Whether a module's search waits for the device's cases before it sends:
 * it has a Search (any input, or the ordinary Search settings) and a runtime
 * piece that reads them. The ONE predicate both sides decide from: the case
 * database provider loads the snapshot for such a module
 * (`useCaseDatabaseSnapshot.tsx::caseDatabaseRequirements`), and a
 * submission's values wait for it (`useSearchCsqlRuntime.ts::searchWorld`),
 * so a search never waits on a load nobody requests. Total over every module:
 * the owner-only arm with inputs, which the blueprint schema refuses, reads
 * as a Search here rather than throwing as `effectiveCaseSearchConfig` does.
 */
export function moduleSearchReadsCaseDatabase(
	module: Pick<Module, "caseListConfig" | "caseSearchConfig">,
): boolean {
	const config = module.caseListConfig;
	if (config === undefined) return false;
	const hasSearch =
		config.searchInputs.length > 0 ||
		isOrdinaryCaseSearchConfig(module.caseSearchConfig);
	return hasSearch && searchCsqlReadsCaseDatabase(config);
}

/** The server picks date-add or datetime-add from its operand's type.
 * Until a lookup supplies that type, inspect both possible spellings.
 * Only the function name changes: the device checks its arguments and
 * the same branch and presence conditions in either case. */
function lookupDateChecks(clause: XPathQueryClause) {
	const positions = csqlPositions(clause.expression);
	const unresolved = new Set<string>();
	walkExpressionNodes(clause.expression, (node, path) => {
		if (
			node.kind === "date-add" &&
			node.searchResult === undefined &&
			csqlPositionAt(positions, path) === "server-value" &&
			asTemporalType(
				scalarDataType(typeOf(node.date, clause.context)?.data),
			) === undefined &&
			!expressionLookupsCovered(node.date, undefined)
		)
			unresolved.add(csqlPositionKey(path));
	});
	if (unresolved.size === 0) return;
	return (searchResult: TemporalType): XPathQueryClause => {
		const hooks: AstMapHooks = {
			mapExpression(node, path) {
				if (
					node.kind === "date-add" &&
					node.searchResult === undefined &&
					unresolved.has(csqlPositionKey(path))
				)
					return mapExpressionAst({ ...node, searchResult }, hooks, path);
			},
		};
		return {
			...clause,
			expression: mapExpressionAst(clause.expression, hooks),
		};
	};
}

/** The same guards at opening and validation. No request bytes escape
 * this inspection: the submitted query always needs real column types. */
export function previewSearchChecks(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	config: CaseListConfig,
	caseType: string | undefined,
	lookup: PreviewLookupData | undefined,
	datumId = caseListStepDatumId(doc, moduleUuid),
): Pick<ComposedXPathQuery, "runtimeRejections"> | undefined | null {
	try {
		const naming = lookup?.naming ?? identityLookupWireNaming();
		const clauses = composeXPathQueryClauses(
			config,
			caseType,
			moduleExpressionContexts(doc, moduleUuid, naming),
		);
		if (!clauses) return;
		const checks = (rows: readonly XPathQueryClause[]) =>
			emitXPathQueryClauses(config, rows, naming, undefined, datumId)
				.runtimeRejections ?? [];
		try {
			return { runtimeRejections: checks(clauses) };
		} catch (error) {
			if (lookup !== undefined) throw error;
			const alternatives = clauses.map(lookupDateChecks);
			if (!alternatives.some(Boolean)) throw error;
			// Two alternatives, regardless of how many operands lack types.
			// The mapper shares unchanged subtrees and retains every gate.
			const inspect = (type: TemporalType) =>
				checks(
					clauses.map((clause, index) => alternatives[index]?.(type) ?? clause),
				);
			const runtimeRejections = inspect("date");
			const withTime = inspect("datetime");
			// Both sets are already deduplicated by condition, kind and prompt.
			if (
				runtimeRejections.length !== withTime.length ||
				dedupeRuntimeRejections([...runtimeRejections, ...withTime]).length !==
					runtimeRejections.length
			)
				throw error;
			return { runtimeRejections };
		}
	} catch {
		// A temporarily invalid config supplies no secondary check.
		return null;
	}
}

/** Core checks starting answers as it opens, and Web Apps checks edited
 * answers at submission. Only a guard attached to a prompt can need that
 * data early. A separate clause waits for it at submission. The screen
 * memoizes this inspection while a requested load is missing. */
export function pendingSearchPromptData(
	doc: BlueprintDoc,
	module: Module | undefined,
	missing: { readonly cases: boolean; readonly lookup: boolean },
	data?: PreviewLookupData,
	drawnInputs: readonly SearchInputDef[] = module?.caseListConfig
		?.searchInputs ?? [],
): "cases" | "lookup" | undefined {
	const config = module?.caseListConfig;
	if (!module || !config?.searchInputs.length || !drawnInputs.length) return;
	const cases = missing.cases && moduleSearchReadsCaseDatabase(module);
	if (!cases && !missing.lookup) return;

	// Simple prompts derive a comparison of the answer alone, so omit them.
	const datumId = caseListStepDatumId(doc, module.uuid);
	const caseDatums = new Set<string>();
	const prompts = new Set(drawnInputs.map((input) => input.name));
	let lookup = false;
	const emission = previewSearchChecks(
		doc,
		module.uuid,
		config,
		undefined,
		data,
		(ref) => {
			const id = datumId(ref);
			if (
				id &&
				(ref.kind === "worker-record" || ref.kind === "tile-group-parents")
			)
				caseDatums.add(id);
			return id;
		},
	);
	const waitsForCases = (node: WireExpr): boolean => {
		if (node.k === "path" && node.root.k === "instance") {
			const id = node.root.decl.id;
			if (id.startsWith(LOOKUP_FIXTURE_ID_PREFIX)) lookup = true;
			if (cases && (id === "groups" || id === "locations" || id === "casedb"))
				return true;
			if (
				cases &&
				id === "commcaresession" &&
				node.steps[1]?.name === "data" &&
				caseDatums.has(node.steps[2]?.name ?? "")
			)
				return true;
		}
		return wireChildren(node).some(waitsForCases);
	};
	for (const rejection of emission?.runtimeRejections ?? []) {
		if (
			!rejection.inputNames?.some((name) => prompts.has(name)) ||
			isSilentRuntimeCsqlRejection(rejection.kind)
		)
			continue;
		if (waitsForCases(rejection.condition)) return "cases";
	}
	return lookup && missing.lookup ? "lookup" : undefined;
}

/**
 * Where a piece Preview's synchronous evaluator can't run is evaluated: the
 * Search screen's XPath worker, which runs the device's Java Pattern engine
 * (`engineController.ts::evaluateSearchScreenXPath`). It throws for a piece
 * the worker can't run either.
 *
 * It takes no abort signal. Cancelling a worker request terminates the
 * worker (`workerClient.ts`: a synchronous Pattern evaluation can't read a
 * cancel message, so termination is the only way to stop it), and with it
 * every other request the Search screen has in flight. A superseded
 * evaluation instead stops sending pieces and its result is dropped, and the
 * worker stays.
 */
export type SearchCsqlDeviceEvaluator = (
	xpath: SearchScreenXPath,
) => Promise<XPathValue>;

/** The most times one piece is sent while other scopes take the worker. */
const SUPERSEDED_SENDS = 3;

/**
 * `evaluate`, sending a piece again when another scope took the Search
 * screen's worker from under it (`stale`: another module's Search screen
 * asked it something, so `workerClient.ts` started a fresh worker for that
 * one). The piece never ran to an answer, so sending it again asks the
 * device the same question. A search's values are worked out on the session
 * whatever screen shows (`SearchDeviceValuesRecorder.tsx`), so this is how
 * they meet another screen's checks. Any other failure, a timeout among
 * them, is the piece's own, and stands.
 */
export function resendingWhenSuperseded(
	evaluate: SearchCsqlDeviceEvaluator,
	signal?: AbortSignal,
): SearchCsqlDeviceEvaluator {
	return async (xpath) => {
		for (let sends = 1; ; sends += 1) {
			try {
				return await evaluate(xpath);
			} catch (error) {
				if (
					sends >= SUPERSEDED_SENDS ||
					signal?.aborted === true ||
					!(error instanceof PreviewXPathRuntimeError) ||
					error.failure.code !== "stale"
				)
					throw error;
			}
		}
	};
}

/** Evaluate just the saved case-selection keys the stack sends to the fixture endpoint. */
export async function evaluateEndpointCaseFixtureFilters(
	world: Omit<SearchCsqlWorld, "answers" | "queryFilterKeys">,
) {
	const keys = ["case_id", "case_type"] as const;
	const filters = (world.caseListConfig.searchFilters ?? []).filter(
		(filter) =>
			"value" in filter && keys.some((key) => key === searchRequestKey(filter)),
	);
	const result =
		filters.length > 0
			? await evaluateSearchCsqlRuntime({
					...world,
					answers: new Map(),
					queryFilterKeys: new Set(filters.map(({ uuid }) => uuid)),
				})
			: undefined;
	if (result?.unevaluated) return;
	const values = (key: (typeof keys)[number]) =>
		filters.flatMap((filter) => {
			const value =
				searchRequestKey(filter) === key
					? result?.filterValues?.[filter.uuid]
					: undefined;
			return value === undefined ? [] : [value];
		});
	const caseIds = values("case_id");
	return {
		caseIds: filters.some((filter) => searchRequestKey(filter) === "case_id")
			? caseIds
			: undefined,
		caseTypes: values("case_type"),
	};
}

/**
 * Evaluate a search's runtime pieces over the Search screen's world, in the
 * order Core evaluates the request. `undefined` when the search has no
 * clause to fold. A clause the emitter cannot write yet (a lookup the held
 * snapshot does not name) contributes nothing, and the server leaves it to
 * the store as authored.
 *
 * Each row is its wrapper, `if(<or of obligations>, 'match-none()',
 * concat(…))`: the obligations first, each in turn until one holds (XPath's
 * `or` stops there), and only when none holds the row's text, where each
 * choice's condition is decided before the one branch it takes. A piece in
 * a branch the device doesn't take, or after an obligation that holds, is
 * never evaluated.
 *
 * Each piece runs in Preview's synchronous evaluator first, which holds
 * every function but the ones only the XPath worker runs (a pattern the
 * author wrote, encryption); those go to `onDevice`, one at a time, each
 * awaited before the next is sent, so each runs under its own full
 * watchdog in the one worker. Without `onDevice` (App Tests' server reads,
 * which hold no Java Pattern engine), or where the worker fails too, the
 * piece has no value and the row is `unevaluated`: nothing more of it is
 * sent. Once `signal` aborts, no further piece goes to the worker.
 */
export async function evaluateSearchCsqlRuntime(
	world: SearchCsqlWorld,
	onDevice?: SearchCsqlDeviceEvaluator,
	signal?: AbortSignal,
): Promise<SearchCsqlRuntimeWire | undefined> {
	const clauses =
		world.queryFilterKeys === undefined
			? searchCsqlClauses(
					world.doc,
					world.moduleUuid,
					world.caseListConfig,
					world.lookup?.naming,
					world.session.searchFieldChecks === false,
				)
			: undefined;
	if (clauses === undefined && !world.caseListConfig.searchFilters?.length)
		return undefined;
	const bindings = {
		searchInputInstanceId:
			STANDALONE_SEARCH_INPUT_INSTANCE_ID as SearchInputInstanceId,
		datumId: caseListStepDatumId(world.doc, world.moduleUuid),
		...(world.lookup === undefined
			? {}
			: {
					lookup: {
						naming: world.lookup.naming,
						instanceScope: "suite" as const,
					},
				}),
	};
	const instances = searchCsqlInstances(world);
	const context = evalContext(instances, world.session);
	let dataRefusal: { readonly instanceId: string } | undefined;
	const piece = async (wire: WireExpr): Promise<XPathValue | undefined> => {
		const printed = serializeWire(wire, { target: "preview" });
		const source = printed.text;
		try {
			return evaluate(source, {
				...context,
				invokeGeneratedFunction: searchPatternHandler(wire, printed),
			});
		} catch (error) {
			/* Data the device lacks is Core's refusal of the request, never a
			 * piece the worker could work out instead. */
			const refused = previewDataRefusalOf(error);
			if (refused?.reason.kind === "empty-instance") {
				dataRefusal ??= { instanceId: refused.reason.instanceId };
				return undefined;
			}
			if (onDevice === undefined || signal?.aborted === true) return undefined;
			try {
				return await onDevice({ source, instances });
			} catch {
				return undefined;
			}
		}
	};
	const segments: Record<string, string> = {};
	const choices: Record<string, boolean> = {};
	let refusal: SearchRuntimeValidationKind | undefined;
	let unevaluated = false;
	const filterValues: Record<string, string> = {};
	for (const filter of world.caseListConfig.searchFilters ?? []) {
		if (
			!("value" in filter) ||
			(world.queryFilterKeys !== undefined &&
				!world.queryFilterKeys.has(filter.uuid))
		)
			continue;
		const result = await piece(
			emitSearchFilterValue(
				filter.value,
				filter.uuid,
				moduleExpressionContexts(
					world.doc,
					world.moduleUuid,
					world.lookup?.naming,
				),
				bindings.searchInputInstanceId,
				world.lookup?.naming,
				bindings.datumId,
			),
		);
		if (result === undefined) unevaluated = true;
		else filterValues[filter.uuid] = xpathToString(result);
	}
	for (const [row, clause] of (clauses ?? []).entries()) {
		let tree: CsqlNode;
		try {
			tree = emitCsqlTree(clause.expression, {
				types: clause.context,
				bindings,
			});
		} catch {
			continue;
		}
		const outcome = await evaluateRow(tree, piece, clause.source === "derived");
		if (outcome.kind === "unevaluated") {
			unevaluated = true;
			continue;
		}
		if (outcome.kind === "rejected") {
			choices[rowKey(row)] = true;
			const { rejection } = outcome;
			if (
				refusal === undefined &&
				!isSilentRuntimeCsqlRejection(rejection.kind) &&
				(rejection.inputNames?.length ?? 0) === 0
			)
				refusal = rejection.kind;
			continue;
		}
		for (const [key, value] of outcome.segments)
			segments[rowKey(row, key)] = value;
		for (const [key, value] of outcome.choices)
			choices[rowKey(row, key)] = value;
	}
	return {
		segments,
		choices,
		...(Object.keys(filterValues).length && { filterValues }),
		...(refusal === undefined ? {} : { refusal }),
		...(unevaluated ? { unevaluated: true as const } : {}),
		...(dataRefusal === undefined ? {} : { dataRefusal }),
	};
}

/** One piece's value, or `undefined` where neither evaluator has one. */
type PieceEvaluator = (wire: WireExpr) => Promise<XPathValue | undefined>;

/** What the device sends for one row. */
type RowOutcome =
	| { readonly kind: "unevaluated" }
	| { readonly kind: "rejected"; readonly rejection: RuntimeCsqlRejection }
	| {
			readonly kind: "sent";
			readonly segments: ReadonlyMap<string, string>;
			readonly choices: ReadonlyMap<string, boolean>;
	  };

/**
 * One row as Core evaluates its wrapper. Each obligation is judged as the
 * emitter wrote it, its own guards (the condition that picks its branch,
 * the input's presence) and reads included, so one in a branch not taken
 * holds false on its guard alone. A key the tree reads twice (a row-reading
 * condition printed as it stands and negated) is evaluated once.
 */
async function evaluateRow(
	tree: CsqlNode,
	piece: PieceEvaluator,
	guardsOnly: boolean,
): Promise<RowOutcome> {
	for (const rejection of csqlRuntimeRow(tree).rejections) {
		const holds = await piece(rejection.condition);
		if (holds === undefined) return { kind: "unevaluated" };
		if (toBoolean(holds)) return { kind: "rejected", rejection };
	}
	const segments = new Map<string, string>();
	const choices = new Map<string, boolean>();
	// composeRuntimeFilter matches a simple field directly. Only a failing
	// wrapper changes its meaning, so never send a second copy of the answer.
	if (guardsOnly) return { kind: "sent", segments, choices };
	const segment = async (key: string, wire: WireExpr): Promise<boolean> => {
		if (segments.has(key)) return true;
		const value = await piece(wire);
		if (value === undefined) return false;
		segments.set(key, xpathToString(value));
		return true;
	};
	const choice = async (
		key: string,
		wire: WireExpr,
	): Promise<boolean | undefined> => {
		const known = choices.get(key);
		if (known !== undefined) return known;
		const value = await piece(wire);
		if (value === undefined) return undefined;
		const taken = toBoolean(value);
		choices.set(key, taken);
		return taken;
	};
	const all = async (nodes: readonly CsqlNode[]): Promise<boolean> => {
		for (const node of nodes) if (!(await visit(node))) return false;
		return true;
	};
	/* Whether every piece the device splices in under `node` has a value. The
	 * first piece without one stops the walk: the row is unevaluated, so
	 * nothing after it is worth sending. */
	const visit = async (node: CsqlNode): Promise<boolean> => {
		switch (node.k) {
			case "cmp":
				return all([node.left, node.right]);
			case "and":
			case "or":
				return all(node.items);
			case "not":
			case "group":
			case "guarded":
				return visit(node.item);
			case "query-call":
			case "value-call":
				return all(node.args);
			case "step":
			case "literal":
			case "number":
				return true;
			case "json-list":
				for (const item of node.items)
					if (
						item.k === "runtime" &&
						!(await segment(item.hole.key, item.hole.print ?? item.hole.value))
					)
						return false;
				return true;
			case "runtime":
				return segment(node.hole.key, node.hole.value);
			case "choice": {
				const taken = await choice(node.key, node.condition);
				if (taken === undefined) return false;
				return visit(taken ? node.then : node.else);
			}
			case "presence": {
				const present = await choice(node.key, {
					k: "call",
					fn: "count",
					args: [node.trigger],
				});
				if (present === undefined) return false;
				return !present || visit(node.clause);
			}
			default: {
				const exhaustive: never = node;
				throw new Error(`Unknown CSQL node ${String(exhaustive)}.`);
			}
		}
	};
	if (!(await visit(tree))) return { kind: "unevaluated" };
	return { kind: "sent", segments, choices };
}

/** The instances the device's query screen evaluates the request in. */
function searchCsqlInstances(
	world: SearchCsqlWorld,
): ReadonlyMap<string, XPathInstance> {
	const instances = new Map(
		searchScreenXPathInstances({
			session: world.session,
			answers: searchInputInstanceValues(
				world.caseListConfig.searchInputs,
				world.answers,
			),
			...(world.lookup === undefined ? {} : { lookupData: world.lookup }),
			...(world.sessionData === undefined
				? {}
				: { sessionData: world.sessionData }),
		}),
	);
	instances.set(
		"casedb",
		caseDatabaseXPathInstance(
			world.caseDatabase,
			materializableCaseTypes(world.doc),
		),
	);
	const groups = world.caseDatabase?.workerGroups;
	if (groups) instances.set("groups", workerGroupsXPathInstance(groups));
	const locations = world.caseDatabase?.locations;
	if (locations !== undefined)
		instances.set("locations", locationsXPathInstance(locations, world.doc));
	return instances;
}

function evalContext(
	instances: ReadonlyMap<string, XPathInstance>,
	session: PreviewSearchSessionValues,
): EvalContext {
	return {
		contextPath: "",
		position: 1,
		getValue: () => undefined,
		resolveXPathInstance: (id) => instances.get(id),
		dayNumberEpoch: dayNumberEpochOf(session),
	};
}

/** Each row's values out of the wire. */
function rowValues(
	wire: SearchCsqlRuntimeWire,
	row: number,
): CsqlRuntimeValues {
	const prefix = rowKey(row, "");
	const pick = <T>(record: Readonly<Record<string, T>>) =>
		Object.fromEntries(
			Object.entries(record).flatMap(([key, value]) =>
				key.startsWith(prefix) ? [[key.slice(prefix.length), value]] : [],
			),
		) as Record<string, T>;
	return {
		segments: pick(wire.segments),
		choices: pick(wire.choices),
		...(Object.hasOwn(wire.choices, rowKey(row)) &&
		wire.choices[rowKey(row)] === true
			? { rejected: true }
			: {}),
	};
}

/** Whether a row's obligations hold: the exported search finds nothing. */
export function searchCsqlRejected(wire: SearchCsqlRuntimeWire): boolean {
	return Object.entries(wire.choices).some(
		([key, value]) => value && !key.includes(":"),
	);
}

/** A search's `_xpath_query` rows as HQ is asked them, folded. */
export interface SearchCsqlQuery {
	/** Every row, AND-composed. */
	readonly query: Expression;
	/** The rows no answer reaches: what authored rules alone allow. */
	readonly authored: Expression | undefined;
	/** Whether a row reads an answer, so the worker's search narrows it. */
	readonly readsAnswers: boolean;
	/** A row still needs the device's data or Pattern engine because no value
	 * arrived for it. The store cannot compile that row, so the read refuses. */
	readonly unfoldedDeviceRead: boolean;
	readonly nativeRefusal?: SearchRuntimeValidationKind | "json" | "child-count";
}

/** A search no row restricts: HQ is sent no `_xpath_query`, so it finds
 * every open case of the type. A search whose rows fold to nothing, and a
 * read keyed by case ids, both read as this. */
const UNRESTRICTED_SEARCH_CSQL: SearchCsqlQuery = {
	query: { kind: "match-all" },
	authored: undefined,
	readsAnswers: false,
	unfoldedDeviceRead: false,
};

/**
 * The search's rows folded with the device's values: what HQ's search is
 * asked once the device has built the request. A search with no row is
 * asked nothing beyond its type, never the device list's condition: an
 * independent list condition is the browse list's alone. `lookupNaming` names the lookup tables the rows read, as the
 * browser's evaluation named them (`world.lookup.naming`), so both sides
 * compose each clause in one context and key its pieces alike.
 */
export function foldSearchCsql(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	caseListConfig: CaseListConfig,
	wire: SearchCsqlRuntimeWire,
	lookupNaming?: LookupWireNaming,
): SearchCsqlQuery {
	const clauses = searchCsqlClauses(
		doc,
		moduleUuid,
		caseListConfig,
		lookupNaming,
		searchCsqlRejected(wire),
	);
	if (clauses === undefined) return UNRESTRICTED_SEARCH_CSQL;
	let rows: { readsAnswers: boolean; folded: Expression }[];
	try {
		rows = clauses.flatMap((clause, row) => {
			if (clause.source === "derived" && wire.choices[rowKey(row)] !== true)
				return [];
			return [
				{
					readsAnswers: expressionReferencesAnySearchInput(clause.expression),
					folded: foldCsqlRuntime(clause.expression, rowValues(wire, row), {
						types: clause.context,
					}),
				},
			];
		});
	} catch (error) {
		if (error instanceof InvalidSearchCountError)
			return { ...UNRESTRICTED_SEARCH_CSQL, nativeRefusal: "child-count" };
		if (!(error instanceof InvalidSearchJsonError)) throw error;
		return { ...UNRESTRICTED_SEARCH_CSQL, nativeRefusal: "json" };
	}
	const query = conjunction(rows.map((row) => row.folded)) ?? {
		kind: "match-all",
	};
	let nativeRefusal: SearchRuntimeValidationKind | undefined;
	walkExpressionNodes(query, (node) => {
		if (nativeRefusal || node.kind !== "within-distance") return;
		const center = textLiteral(node.center);
		if (
			node.centerSpelling &&
			center !== undefined &&
			!isValidWrittenHqGeopoint(center)
		)
			nativeRefusal = "geopoint";
		const radius =
			typeof node.distance === "number"
				? undefined
				: textLiteral(node.distance);
		if (
			!nativeRefusal &&
			node.radiusSpelling &&
			radius !== undefined &&
			parseWrittenHqSearchRadius(radius) === undefined
		)
			nativeRefusal = "positive-number";
	});
	return {
		...(nativeRefusal && { nativeRefusal }),
		unfoldedDeviceRead: rows.some((row) =>
			csqlRuntimeRoots(row.folded).some((root) => readsDeviceData(root.node)),
		),
		query,
		authored: conjunction(
			rows.filter((row) => !row.readsAnswers).map((row) => row.folded),
		),
		readsAnswers: rows.some((row) => row.readsAnswers),
	};
}

function textLiteral(value: Expression): string | undefined {
	return value.kind === "term" &&
		value.term.kind === "literal" &&
		typeof value.term.value === "string"
		? value.term.value
		: undefined;
}

/** A query over the device's data or a pattern only the XPath worker can
 * evaluate must be folded before the store reads a Search. The store can
 * read a chosen case's property itself with its id bound. */
function readsDeviceData(node: Expression | Term): boolean {
	if (node.kind === "call" && node.fn === "replace") return true;
	if (node.kind === "project" && readChosenCaseProperty(node) !== undefined)
		return false;
	switch (node.kind) {
		case "matches-pattern":
		case "cases":
		case "selected-cases":
		case "worker-groups":
		case "locations":
		case "project":
			return true;
		default:
			return expressionChildren(node).some(
				(child) => child.kind !== "relation" && readsDeviceData(child.value),
			);
	}
}

/**
 * The search rows one Results read compiles: none for a read keyed by case
 * ids (`keyed`: the case the no-matches form registered, which the device
 * shows by its id, the wire's return frame, not by the search), the rows
 * folded with the browser's values otherwise. Always defined, so a searched
 * read never falls back to the browse list's condition.
 */
export function searchCsqlForRead(args: {
	readonly keyed: boolean;
	readonly doc: BlueprintDoc;
	readonly moduleUuid: Uuid;
	readonly caseListConfig: CaseListConfig;
	readonly wire: SearchCsqlRuntimeWire | undefined;
	readonly lookupNaming?: LookupWireNaming;
}): SearchCsqlQuery {
	if (args.keyed) return UNRESTRICTED_SEARCH_CSQL;
	return foldSearchCsql(
		args.doc,
		args.moduleUuid,
		args.caseListConfig,
		args.wire ?? { segments: {}, choices: {} },
		args.lookupNaming,
	);
}

function conjunction(clauses: readonly Expression[]): Expression | undefined {
	const [first, second, ...rest] = clauses;
	if (first === undefined) return undefined;
	return second === undefined
		? first
		: { kind: "and", clauses: [first, second, ...rest] };
}

/**
 * A runtime-values bag that crossed the wire, checked for shape: plain
 * objects of strings and booleans. Anything else is refused, never repaired.
 */
export function parseSearchCsqlRuntimeWire(
	value: unknown,
): SearchCsqlRuntimeWire | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null)
		throw new SearchCsqlRuntimeError();
	const { segments, choices, filterValues, refusal, unevaluated, dataRefusal } =
		value as Record<string, unknown>;
	const refusedIn =
		typeof dataRefusal === "object" &&
		dataRefusal !== null &&
		Object.keys(dataRefusal).length === 1 &&
		typeof (dataRefusal as { instanceId?: unknown }).instanceId === "string"
			? (dataRefusal as { instanceId: string }).instanceId
			: undefined;
	if (
		!plainRecord(segments, (entry) => typeof entry === "string") ||
		!plainRecord(choices, (entry) => typeof entry === "boolean") ||
		!(
			filterValues === undefined ||
			plainRecord(filterValues, (entry) => typeof entry === "string")
		) ||
		!(refusal === undefined || isSearchRuntimeValidationKind(refusal)) ||
		!(unevaluated === undefined || unevaluated === true) ||
		!(dataRefusal === undefined || refusedIn !== undefined)
	)
		throw new SearchCsqlRuntimeError();
	return {
		segments: segments as Record<string, string>,
		choices: choices as Record<string, boolean>,
		...(filterValues !== undefined && {
			filterValues: filterValues as Record<string, string>,
		}),
		...(refusal === undefined ? {} : { refusal }),
		...(unevaluated === true ? { unevaluated } : {}),
		...(refusedIn === undefined
			? {}
			: { dataRefusal: { instanceId: refusedIn } }),
	};
}

function isSearchRuntimeValidationKind(
	value: unknown,
): value is SearchRuntimeValidationKind {
	return (searchRuntimeValidationKinds as readonly unknown[]).includes(value);
}

function plainRecord(
	value: unknown,
	entryOk: (entry: unknown) => boolean,
): boolean {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.values(value).every(entryOk)
	);
}

/** The most menus an entry passes through that a read may name. */
const MAX_CHOSEN_CASES = 64;

/**
 * The chosen cases a browse list's read carries, checked for shape: at most
 * 64 menus, each a module UUID naming one case id of 1 to 255 characters.
 * Each id is a bound parameter fenced by app and Project in the store, so
 * the check guards the request, not the data.
 */
export function parseChosenCaseIds(
	value: unknown,
): Readonly<Record<string, string>> | undefined {
	if (value === undefined) return undefined;
	if (
		!plainRecord(
			value,
			(entry) =>
				typeof entry === "string" && entry.length > 0 && entry.length <= 255,
		) ||
		Object.keys(value as object).length > MAX_CHOSEN_CASES
	)
		throw new ChosenCaseIdsError();
	return value as Readonly<Record<string, string>>;
}

/** The chosen cases reached the read in a shape Preview never sends. */
export class ChosenCaseIdsError extends Error {
	constructor() {
		super(
			"The cases chosen before this list didn't arrive as one case id per menu. Each needs to be text of 1 to 255 characters, for at most 64 menus. Look at what the case list sent with its read.",
		);
		this.name = "ChosenCaseIdsError";
	}
}

/** The search's device values reached the read in a shape Preview never
 * sends. */
export class SearchCsqlRuntimeError extends Error {
	constructor() {
		super(
			"The values this search worked out on the device didn't arrive as text and true-or-false answers keyed by search clause, with at most one known kind of check that failed and an optional mark that a clause couldn't be worked out. Look at what the Search screen sent with the Results read.",
		);
		this.name = "SearchCsqlRuntimeError";
	}
}
