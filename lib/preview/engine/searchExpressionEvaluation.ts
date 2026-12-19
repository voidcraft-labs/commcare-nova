// lib/preview/engine/searchExpressionEvaluation.ts
//
// Runtime evaluation for the case-search expression surfaces: prompt
// defaults and hidden values, the excluded-owner expression, prompt
// conditions and checks, and lookup-backed prompt choices. The device
// evaluates each over its query screen's instances, so Preview prints the
// stored tree with the shared wire emitter at the Preview target and
// evaluates that text over the same instances
// (`xpathInstances.ts::searchScreenXPathInstances`): the session, the
// answers as `search-input:results`, and the lookup fixtures under their
// suite ids. Nothing is substituted or folded into the tree first.
//
// There is no case row on this screen. Search prompt defaults and hidden
// query values run against the session and search-input instances, not
// against a selected case.

import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import { caseListStepDatumId } from "@/lib/commcare/formLinkProjection";
import { searchChoiceDeclarations } from "@/lib/commcare/hq/searchChoiceDeclarations";
import {
	identityLookupWireNaming,
	type LookupWireNaming,
	lookupTypeIndexFromNaming,
} from "@/lib/commcare/lookup/naming";
import { lookupOptionsNodeset } from "@/lib/commcare/lookupOptions";
import {
	isSearchChoiceFixture,
	searchChoiceFixtureSource,
	searchChoicePaths,
} from "@/lib/commcare/queriedChoices";
import { excludedOwnerClauseWritten } from "@/lib/commcare/suite/case-list/nodesetFilter";
import { toWire } from "@/lib/commcare/xpath/wire/fromExpression";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { SerializedWire, WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	type CaseType,
	effectiveCaseSearchConfig,
	type Module,
	ownRecordValue,
	type SearchInputDef,
	type SelectSearchInputDef,
	searchChoiceExpressions,
	searchInputLookupSortColumnId,
	searchPromptStartingExpression,
} from "@/lib/domain";
import { documentAnswerBy } from "@/lib/domain/answers";
import type { BlueprintDoc } from "@/lib/domain/blueprint";
import type { CalloutCommand } from "@/lib/domain/calloutCommand";
import { substituteUnansweredSearchInputs } from "@/lib/domain/expression";
import {
	type ExpressionContext,
	slotContext,
} from "@/lib/domain/expression/context";
import { EMPTY_LOOKUP_TYPES } from "@/lib/domain/expression/lookupTypes";
import { isSearchPromptConstraint } from "@/lib/domain/expression/profiles";
import type {
	Expression,
	ModuleExpressionSlotRef,
	SessionContextField,
} from "@/lib/domain/expression/types";
import type { Uuid } from "@/lib/domain/uuid";
import { projectChoices } from "@/lib/preview/xpath/choiceRows";
import { toBoolean, xpathToString } from "@/lib/preview/xpath/coerce";
import { evaluateInDeviceZone } from "@/lib/preview/xpath/coreDays";
import { evaluate, evaluateRuntime } from "@/lib/preview/xpath/evaluator";
import { invokeGeneratedJavaRosaFunction } from "@/lib/preview/xpath/generatedJavaRosaFunctions";
import {
	type XPathInstance,
	XPathNodesetCardinalityError,
} from "@/lib/preview/xpath/runtimeValues";
import { dayNumberEpochOf, type EvalContext } from "@/lib/preview/xpath/types";
import { snapshotXPathWorkerInstances } from "@/lib/preview/xpath/workerProjection";
import type { XPathWorkerInstances } from "@/lib/preview/xpath/workerProtocol";
import { PreviewDataRefusal } from "./dataRefusal";
import { expressionReadsCaseDatabase } from "./expressionCaseReads";
import {
	type PreviewSearchSessionValues,
	previewUserPropertySlugMap,
} from "./identity";
import {
	expressionLookupsCovered,
	type LookupChoice,
	lookupChoicesFromNodeset,
	lookupOptionsSourceCovered,
	type PreviewLookupData,
} from "./lookupEvaluation";
import {
	type SearchInputValues,
	searchInputInstanceValues,
} from "./runtimeBindings";
import { withPromptObservations } from "./searchPromptObservations";
import { setStartingRangeValues } from "./searchRangeAnswer";
import {
	type CaseDatabaseSnapshot,
	SEARCH_INPUT_INSTANCE_ID,
	searchInputXPathInstance,
	searchScreenXPathInstances,
	secondaryXPathInstances,
} from "./xpathInstances";

/** Bulk helpers evaluate several different slots. Each one obtains its own
 * context from the same saved module and held lookup snapshot. */
export interface PreviewSearchEnvironment {
	/** Only the running Search screen and its result claim exchange device observations. */
	readonly promptObservations?: "capture" | SearchInputValues;
	readonly doc: BlueprintDoc;
	readonly moduleUuid: Uuid;
	/** Core checks initialized answers before Web Apps posts widget values. */
	readonly openingSearch?: true;
	/** A Results read has only this Search's posted answers. The device
	 * already judged any earlier named answers in its own query history. */
	readonly replayingSubmission?: true;
	readonly lookup?: PreviewLookupData;
	/** The session datums chosen before this Search screen, `session/data`:
	 * the map `entrySessionData.ts::caseListStepSession` builds for the
	 * module's case list step. */
	readonly sessionData?: Readonly<Record<string, string>>;
	/** The device's cases and places, where the evaluator holds them (the
	 * browser does; the server's Results read does not). `null` while the
	 * snapshot loads. */
	readonly caseDatabase?: CaseDatabaseSnapshot | null;
	readonly installationProfileUuid?: Uuid;
	readonly searchFormCommand?: Extract<CalloutCommand, { kind: "form" }>;
	/** Answer records of completed inline queries on this worker’s route. */
	readonly earlierSearchAnswers?: ReadonlyMap<
		string,
		Readonly<Record<string, string>>
	>;
}

const identitySearchFixtureNaming = identityLookupWireNaming();

/** What a Search's printed text asks of the module's choice declarations:
 * the instances it needs, under which installation profile and form command. */
interface DeclarationRequest {
	readonly needed: ReadonlySet<string>;
	readonly installationProfileUuid: Uuid | undefined;
	readonly formCommand: PreviewSearchEnvironment["searchFormCommand"];
}

/** The choice declarations a Search's printed text reads, kept per settled
 * document, lookup naming, module and request. The request is spelled by
 * what `searchChoiceDeclarations` reads of it: the needed instances, the
 * profile, and the form command's module and form. */
const searchProjectionDeclarations = documentAnswerBy(
	"preview search choice declarations",
	(
		// The held lookup snapshot's naming, or the identity naming above:
		// neither is written while it is held.
		naming: LookupWireNaming,
		moduleUuid: Uuid,
		request: DeclarationRequest,
	) => [
		naming,
		moduleUuid,
		request.installationProfileUuid,
		request.formCommand?.module,
		request.formCommand?.form,
		[...request.needed].sort().join("\u0000"),
	],
	(doc, naming, moduleUuid, request) =>
		searchChoiceDeclarations(
			doc,
			naming,
			moduleUuid,
			request.needed,
			request.installationProfileUuid,
			request.formCommand,
		),
);

function projectionDeclarations(
	environment: PreviewSearchEnvironment,
	needed: ReadonlySet<string>,
): ReadonlyMap<string, string | null> | undefined {
	if (!needed.size) return undefined;
	return searchProjectionDeclarations(
		environment.doc,
		environment.lookup?.naming ?? identitySearchFixtureNaming,
		environment.moduleUuid,
		{
			needed,
			installationProfileUuid: environment.installationProfileUuid,
			formCommand: environment.searchFormCommand,
		},
	);
}

/**
 * One Search screen evaluation: the printed text and the instances it reads.
 * A caller with another evaluator (the XPath worker, for a pattern-bearing
 * constraint) runs the same text over the same instances.
 */
export interface SearchScreenXPath {
	readonly source: string;
	readonly instances: ReadonlyMap<string, XPathInstance>;
}

/** A single round of prompt checks shares the same seeded answers. */
type PromptInstances = (
	needed: ReadonlySet<string>,
	test: WireExpr,
) => SearchScreenXPath["instances"];

/** One pass over prompt choices or checks. An edit replaces the answer
 * map, but the restored data a prompt can read stays the same throughout
 * the pass. Keep absent instances absent, and give each expression only
 * the restored trees named by its emitted paths. */
export function searchScreenInstances(
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
) {
	const primary = new WeakMap<
		SearchInputValues,
		SearchScreenXPath["instances"]
	>();
	const restored = new Map<
		string | readonly CaseType[],
		XPathInstance | undefined
	>();
	// Every picker on this menu can read the same earlier Searches. Index
	// their names only if a printed path actually asks for one of them.
	let supplierById: Map<string, Uuid> | undefined;
	return (
		answers: SearchInputValues,
		needed: ReadonlySet<string>,
		generatedCaseTypes?: readonly CaseType[],
		suppliers?: ExpressionContext["searchChoiceSuppliers"],
	): SearchScreenXPath["instances"] => {
		let base = primary.get(answers);
		if (!base) {
			base = searchScreenXPathInstances({
				session,
				answers,
				sessionData: environment.sessionData,
				requiredInstances: new Set(),
			});
			primary.set(answers, base);
		}
		// The worker snapshots every returned tree. A pattern on the worker's
		// username must not copy every prompt answer once per condition.
		const instances = new Map<string, XPathInstance>();
		for (const id of needed) {
			const primaryInstance = base.get(id);
			if (primaryInstance) {
				instances.set(id, primaryInstance);
				continue;
			}
			// Generated checks materialize their own catalog. A predicate
			// or choice can instead read the declared case properties.
			const key =
				id === "casedb" && generatedCaseTypes ? generatedCaseTypes : id;
			if (id.startsWith(`${SEARCH_INPUT_INSTANCE_ID}:`)) {
				const earlier = environment.earlierSearchAnswers;
				if (
					!suppliers ||
					!earlier?.size ||
					session.keepsSearchAnswersAfterQuery === false
				)
					continue;
				if (!supplierById) {
					supplierById = new Map();
					for (const [supplier, name] of suppliers)
						supplierById.set(`${SEARCH_INPUT_INSTANCE_ID}:${name}`, supplier);
				}
				if (!restored.has(id)) {
					const supplier = supplierById.get(id);
					if (!supplier) continue;
					const record = earlier.get(supplier);
					restored.set(
						id,
						record &&
							searchInputXPathInstance(new Map(Object.entries(record)), id),
					);
				}
			} else if (!restored.has(key)) {
				const extra = searchScreenXPathInstances({
					requiredInstances: new Set([id]),
					session,
					answers: new Map(),
					lookupData: environment.lookup,
					caseDatabase: environment.caseDatabase ?? undefined,
					caseTypes: generatedCaseTypes ?? environment.doc.caseTypes ?? [],
					organization: environment.doc,
				});
				restored.set(key, extra.get(id));
			}
			const instance = restored.get(key);
			if (instance) instances.set(id, instance);
		}
		return instances;
	};
}

function searchInputContext(
	environment: PreviewSearchEnvironment,
	searchInputUuid: Uuid,
	slot: Extract<
		ModuleExpressionSlotRef,
		{ member: { searchInputUuid: Uuid } }
	>["slot"],
	lookupTypes = lookupTypeIndexFromNaming(environment.lookup?.naming) ??
		EMPTY_LOOKUP_TYPES,
): ExpressionContext {
	const context = slotContext(
		environment.doc,
		{
			entity: "module",
			uuid: environment.moduleUuid,
			slot,
			member: { searchInputUuid },
		},
		lookupTypes,
	);
	if (context === undefined)
		throw new Error(
			`Search input '${searchInputUuid}' has no '${slot}' evaluation context in this module.`,
		);
	return context;
}

/** The worker request world of one Search screen evaluation: its instances
 * as structured-clone snapshots, with no main instance and no context node. */
export function searchScreenWorkerInstances(
	xpath: SearchScreenXPath,
): XPathWorkerInstances {
	return {
		secondary: snapshotXPathWorkerInstances(xpath.instances),
		contextPath: "",
		position: 1,
	};
}

function instanceIds(printed: SerializedWire) {
	return new Set(Array.from(printed.instances, ({ id }) => id));
}

export function searchDefaultsReadRestoredCases(
	inputs: readonly SearchInputDef[],
): boolean {
	return inputs.some((input) => {
		const value = searchPromptStartingExpression(input);
		return value !== undefined && expressionReadsCaseDatabase(value);
	});
}

function searchRestoredInstances(
	environment:
		| Pick<PreviewSearchEnvironment, "doc" | "caseDatabase">
		| undefined,
) {
	return {
		caseDatabase: environment?.caseDatabase ?? undefined,
		caseTypes: environment?.doc.caseTypes ?? undefined,
		organization: environment?.doc,
	};
}

export function searchChoicesReadRestoredCases(
	inputs: readonly SearchInputDef[],
): boolean {
	return inputs.some((input) => {
		const options = "options" in input ? input.options : undefined;
		return (
			options?.kind === "restored-case-names" ||
			(options?.kind === "query" &&
				searchChoiceExpressions(options).some((expression) =>
					expressionReadsCaseDatabase(expression),
				))
		);
	});
}

export function searchConstraintsReadRestoredCases(
	inputs: readonly SearchInputDef[],
): boolean {
	return inputs.some(
		(input) =>
			input.kind !== "hidden" &&
			[input.required?.when, input.validation?.rule].some(
				(predicate) =>
					predicate !== undefined && expressionReadsCaseDatabase(predicate),
			),
	);
}

export function searchScreenTree(
	expression: Expression,
	types: ExpressionContext,
	session: PreviewSearchSessionValues,
	lookupData: PreviewLookupData | undefined,
	datumId?: ReturnType<typeof caseListStepDatumId>,
	userPropertySlugs = previewUserPropertySlugMap(session),
): WireExpr {
	return toWire(expression, {
		target: "preview",
		types,
		bindings: {
			searchInputInstanceId: SEARCH_INPUT_INSTANCE_ID,
			...(datumId && { datumId }),
			userPropertySlugs,
			...(lookupData === undefined
				? {}
				: {
						lookup: { naming: lookupData.naming, instanceScope: "suite" },
					}),
		},
	});
}

/** The structural world of the Search screen: no case row and no form
 *  instance, only the named instances the device's query screen holds,
 *  counting day numbers from its platform's epoch. */
function searchScreenEvalContext(
	instances: ReadonlyMap<string, XPathInstance>,
	session: PreviewSearchSessionValues,
): EvalContext {
	return {
		searchScreen: true,
		contextPath: "",
		position: 1,
		getValue: () => undefined,
		resolveXPathInstance: (instanceId) => instances.get(instanceId),
		invokeGeneratedFunction: invokeGeneratedJavaRosaFunction,
		dayNumberEpoch: dayNumberEpochOf(session),
	};
}

/**
 * Evaluate one search expression over the Search screen's instances, with
 * `inputValues` as the answers the search-input instance holds (a completed
 * date range as Core's one `__range__` value).
 */
export function evaluatePreviewSearchExpression(
	expression: Expression,
	types: ExpressionContext,
	session: PreviewSearchSessionValues,
	inputValues: SearchInputValues = new Map(),
	searchInputs: readonly SearchInputDef[] = [],
	lookupData?: PreviewLookupData,
	sessionData?: Readonly<Record<string, string>>,
	environment?: Pick<
		PreviewSearchEnvironment,
		"doc" | "caseDatabase" | "openingSearch"
	>,
): string {
	const printed = serializeWire(
		searchScreenTree(expression, types, session, lookupData),
		{ target: "preview" },
	);
	const instances = searchScreenXPathInstances({
		requiredInstances: instanceIds(printed),
		session,
		answers: searchInputInstanceValues(searchInputs, inputValues, {
			opening: environment?.openingSearch,
			searchAnswerSource: session.searchAnswerSource,
		}),
		...searchRestoredInstances(environment),
		...(lookupData === undefined ? {} : { lookupData }),
		...(sessionData === undefined ? {} : { sessionData }),
	});
	return xpathToString(
		evaluate(printed.text, searchScreenEvalContext(instances, session)),
	);
}

/** The inline datum runs the saved list's owner clause with no Search answers. */
export function authoredInlineSearchOwnerIds(
	module: Pick<Module, "caseListConfig" | "caseSearchConfig">,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
): readonly string[] | undefined {
	const search = effectiveCaseSearchConfig(module);
	const owner = search?.excludedOwnerIds;
	if (
		!search?.formsReadSearch ||
		search.projectSearch ||
		owner === undefined ||
		!excludedOwnerClauseWritten(owner)
	)
		return undefined;
	const context = moduleExpressionContexts(
		environment.doc,
		environment.moduleUuid,
		environment.lookup?.naming,
	)({ slot: "excluded_owner_ids" });
	return parseExcludedOwnerIds(
		evaluatePreviewSearchExpression(
			substituteUnansweredSearchInputs(owner),
			context,
			session,
			undefined,
			module.caseListConfig?.searchInputs,
			environment.lookup,
			environment.sessionData,
			environment,
		),
	);
}

/**
 * Evaluate a search-screen predicate against the same values CommCare exposes
 * while the worker is filling the search form. Input reads see the live
 * draft, a completed date range as Core's one value; session reads see the
 * authenticated preview worker. There is no selected case on this screen.
 */
export function evaluatePreviewSearchPredicate(
	predicate: Expression,
	types: ExpressionContext,
	environment: PreviewSearchEnvironment,
	searchInputs: readonly SearchInputDef[],
	session: PreviewSearchSessionValues,
	inputValues: SearchInputValues = new Map(),
	instancesFor?: PromptInstances,
): boolean {
	const xpath = emitPreviewSearchPredicate(
		predicate,
		types,
		environment,
		searchInputs,
		session,
		inputValues,
		instancesFor,
	);
	return toBoolean(
		evaluate(xpath.source, searchScreenEvalContext(xpath.instances, session)),
	);
}

/**
 * The text a search-screen predicate evaluates as, with the instances it
 * reads, so that a caller with a different evaluator (the XPath worker, for
 * a pattern-bearing constraint) runs the same bytes over the same world the
 * scalar path does.
 *
 * A hidden input the bag does not carry is seeded here: the device holds
 * every hidden prompt's value from the moment it builds the query screen
 * (`org/commcare/session/RemoteQuerySessionManager.java::initUserAnswers`,
 * which `util/screen/QueryScreen.java::init` reaches through
 * `buildQuerySessionManager`), so a condition reading one judges the seeded
 * value before the worker searches, not blank. A bag that already carries
 * the value (the submitted answers) keeps it.
 */
export function emitPreviewSearchPredicate(
	predicate: Expression,
	types: ExpressionContext,
	environment: PreviewSearchEnvironment,
	searchInputs: readonly SearchInputDef[],
	session: PreviewSearchSessionValues,
	inputValues: SearchInputValues = new Map(),
	instancesFor?: PromptInstances,
): SearchScreenXPath {
	const lookupData = environment.lookup;
	const listAction = types.slot.slot === "case_list_action_condition";
	const beforeSearch = types.slot.slot === "search_button_display_condition";
	// Even a prompt without a generated guard can run a pattern in the
	// worker. Only build restored instances named by its printed check.
	const test = searchScreenTree(
		predicate,
		types,
		session,
		lookupData,
		listAction
			? caseListStepDatumId(environment.doc, environment.moduleUuid)
			: undefined,
	);
	const printed = serializeWire(test, { target: "preview" });
	if (listAction || beforeSearch)
		return {
			source: printed.text,
			instances: secondaryXPathInstances({
				session,
				lookupData: lookupData ?? null,
				sessionData: environment.sessionData,
				caseDatabase: environment.caseDatabase ?? null,
				caseTypes: environment.doc.caseTypes ?? [],
				suiteScope: new Map(
					Array.from(printed.instances, ({ id, src }) => [id, src] as const),
				),
				includeFixtureAliases: true,
			}),
		};
	const requiredInstances = instanceIds(printed);
	if (instancesFor)
		return {
			source: printed.text,
			instances: instancesFor(requiredInstances, test),
		};
	const constraintCases =
		isSearchPromptConstraint(types.slot.slot) &&
		environment.caseDatabase != null &&
		expressionReadsCaseDatabase(predicate)
			? environment.caseDatabase
			: undefined;
	return {
		source: printed.text,
		instances: searchScreenXPathInstances({
			requiredInstances,
			session,
			answers: searchInputInstanceValues(
				searchInputs,
				withSeededHiddenValues(searchInputs, inputValues, session, environment),
				{
					opening: environment.openingSearch,
					searchAnswerSource: session.searchAnswerSource,
				},
			),
			lookupData,
			caseDatabase: constraintCases,
			caseTypes: environment.doc.caseTypes ?? [],
			organization: environment.doc,
			sessionData: environment.sessionData,
		}),
	};
}

/** The bag with every hidden input it lacks resolved in, or the bag
 *  itself when it already holds them all (or there are none). */
export function withSeededHiddenValues(
	searchInputs: readonly SearchInputDef[],
	inputValues: SearchInputValues,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
): SearchInputValues {
	if (session.hiddenSearchField === "editable") return inputValues;
	const missing = searchInputs.filter(
		(input) => input.kind === "hidden" && !inputValues.has(input.name),
	);
	if (missing.length === 0) return inputValues;
	return new Map([
		...inputValues,
		...resolveSearchHiddenValues(missing, session, environment),
	]);
}

/**
 * Resolve the session-instance path spellings the on-device emitters
 * print (`instance('commcaresession')/session/...`; the explicit instance
 * resolver receives `/session/...`). Shared with every
 * preview surface that evaluates emitted predicates outside a form
 * context; non-session paths return `undefined` so callers can chain
 * their own resolution.
 */
export function sessionInstancePathValue(
	path: string,
	session: PreviewSearchSessionValues,
	/** The entry's session map, `session/data/<id>` → value. */
	data: Readonly<Record<string, string>> = {},
): string | undefined {
	const dataPrefix = "/session/data/";
	if (path.startsWith(dataPrefix)) {
		return ownRecordValue(data, path.slice(dataPrefix.length));
	}

	const contextPrefix = "/session/context/";
	if (path.startsWith(contextPrefix)) {
		const field = path.slice(contextPrefix.length) as SessionContextField;
		return session.context[field];
	}

	const userPrefix = "/session/user/data/";
	if (path.startsWith(userPrefix)) {
		return ownRecordValue(session.user, path.slice(userPrefix.length));
	}

	return undefined;
}

/** Starting expressions all read the same empty answer bag. Each used
 * fixture is built once even when several hidden prompts read it. */
function startingExpressions(
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	values: Map<string, string>,
) {
	const instancesFor = searchScreenInstances(session, environment);
	const empty = new Map<string, string>();
	// A live fixture snapshot can have open definitions. Keep its types
	// through this pass only, alongside the instances built from its rows.
	let lookupTypes: ReturnType<typeof lookupTypeIndexFromNaming>;
	function context(input: SearchInputDef) {
		lookupTypes ??=
			lookupTypeIndexFromNaming(environment.lookup?.naming) ??
			EMPTY_LOOKUP_TYPES;
		return searchInputContext(
			environment,
			input.uuid,
			input.kind === "hidden"
				? "search_input_hidden_value"
				: "search_input_default",
			lookupTypes,
		);
	}
	let propertySlugs: ReturnType<typeof previewUserPropertySlugMap> | undefined;
	function read(
		input: SearchInputDef,
		expression: Expression,
		types: ExpressionContext,
	) {
		propertySlugs ??= previewUserPropertySlugMap(session);
		const printed = serializeWire(
			searchScreenTree(
				expression,
				types,
				session,
				environment.lookup,
				undefined,
				propertySlugs,
			),
			{ target: "preview" },
		);
		const instances = instancesFor(empty, instanceIds(printed));
		const context = searchScreenEvalContext(instances, session);
		const range = input.kind !== "hidden" && input.type === "date-range";
		return withPromptObservations(
			range ? undefined : environment.promptObservations,
			input.name,
			dayNumberEpochOf(session),
			values,
			(observeVolatile) =>
				xpathToString(evaluate(printed.text, { ...context, observeVolatile })),
		);
	}
	function setHidden(input: SearchInputDef) {
		if (input.kind !== "hidden") return;
		const starting = searchPromptStartingExpression(input);
		if (
			starting === undefined ||
			!expressionLookupsCovered(starting, environment.lookup)
		)
			return;
		values.set(input.name, read(input, starting, context(input)));
	}
	return { read, setHidden, context };
}

/**
 * Resolve prompt defaults in displayed order. CommCare evaluates every prompt
 * default against the session context before it constructs the search-input
 * instance, so sibling defaults do not feed one another. Preview mirrors that
 * lifecycle by evaluating each expression with an empty input bag.
 */
export function resolveSearchInputDefaults(
	searchInputs: readonly SearchInputDef[],
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	deviceTimeZone?: string,
	openedRanges?: ReadonlyMap<Uuid, Readonly<Record<string, string>>>,
): SearchInputValues {
	const lookupData = environment.lookup;
	const values = new Map<string, string>();
	const starting = startingExpressions(session, environment, values);
	// Within one module all date-range defaults share the same slot profile.
	// Reuse its checked context and the manager's instance tree for the opening.
	let rangeContext: ExpressionContext | undefined;
	let ownedRanges: Set<Uuid> | undefined;

	for (const input of searchInputs) {
		if (input.kind === "address" && session.searchAddressPicker === false)
			continue;
		if (input.kind === "hidden") {
			if (session.hiddenSearchField === "editable") starting.setHidden(input);
			continue;
		}
		const opening = openedRanges?.get(input.uuid);
		if (opening) {
			for (const [key, value] of Object.entries(opening))
				values.set(key, value);
			continue;
		}
		const inputDefault = searchPromptStartingExpression(input);
		if (inputDefault === undefined) continue;
		/* A default whose carriers the held snapshot doesn't COVER (not
		 * loaded yet, or a valid edit the stale-while-revalidate snapshot
		 * predates) contributes nothing THIS resolution; the run-state
		 * reconciler updates untouched prompts when the covering snapshot
		 * lands and the defaults revision moves. */
		if (!expressionLookupsCovered(inputDefault, lookupData)) {
			continue;
		}
		const isRange = input.type === "date-range";
		if (isRange && !ownedRanges) {
			ownedRanges = new Set(
				environment.doc.modules[
					environment.moduleUuid
				]?.caseListConfig?.searchInputs
					.filter(
						(field) => field.kind !== "hidden" && field.type === "date-range",
					)
					.map((field) => field.uuid),
			);
		}
		const types: ExpressionContext =
			isRange && rangeContext && ownedRanges?.has(input.uuid)
				? {
						...rangeContext,
						slot: {
							entity: "module" as const,
							uuid: environment.moduleUuid,
							slot: "search_input_default" as const,
							member: { searchInputUuid: input.uuid },
						},
					}
				: starting.context(input);
		if (isRange && ownedRanges?.has(input.uuid)) rangeContext = types;
		const value = evaluateInDeviceZone(deviceTimeZone, () =>
			starting.read(input, inputDefault, types),
		);
		if (isRange) {
			setStartingRangeValues(
				values,
				input.name,
				value,
				dayNumberEpochOf(session),
				deviceTimeZone,
			);
		} else {
			// Core's Query Manager keeps the initialized node and its text.
			// A Text default can supply a blank node or boundary whitespace.
			values.set(input.name, value);
		}
	}
	return values;
}

/**
 * Resolve every hidden input's system-generated value at the moment the
 * worker searches. CommCare seeds a hidden prompt's `default` into the
 * answers when it builds the query screen and re-evaluates it on every
 * rebuild (`util/screen/QueryScreen.java::init`), so the value a search
 * carries is the one current when the worker pressed Search, never a
 * value typed by the worker. A hidden input reads no sibling answer
 * (the validator refuses `input(...)` in its value), so each expression
 * evaluates over the session alone. A value whose lookup carriers the
 * held snapshot does not cover contributes nothing this resolution. A
 * configured blank default still supplies a node when Query Manager opens.
 * A hidden prompt with no default supplies no answer.
 */
export function resolveSearchHiddenValues(
	searchInputs: readonly SearchInputDef[],
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
): SearchInputValues {
	const values = new Map<string, string>();
	const starting = startingExpressions(session, environment, values);
	for (const input of searchInputs) starting.setHidden(input);
	return values;
}

/**
 * The choices a lookup-backed Search prompt offers right now: the source
 * table's rows in the order of the sort column's text (the label column's
 * when none is chosen), as the device lists them, filtered by the authored row filter over
 * table columns, session values and current search answers. `undefined` while the held snapshot
 * does not cover the source, which the widget renders as its loading
 * state; blank or duplicate values stay in the list, exactly as the device
 * fixture would carry them.
 */
export function resolveSearchInputChoices(
	input: SelectSearchInputDef,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	answers: SearchInputValues = new Map(),
	instancesFor = searchScreenInstances(session, environment),
): readonly LookupChoice[] | undefined {
	if (input.options.kind === "restored-case-names") {
		const { caseType, status = "open" } = input.options;
		return environment.caseDatabase?.rows
			.filter(
				(row) =>
					row.case_type === caseType && (row.status ?? "open") === status,
			)
			.map((row) => ({
				key: row.case_id,
				value: row.case_name ?? "",
				label: row.case_name ?? "",
			}))
			.sort((left, right) =>
				left.label < right.label ? -1 : left.label > right.label ? 1 : 0,
			);
	}
	if (input.options.kind === "query") {
		const { lookup, caseDatabase } = environment;
		if (searchChoicesReadRestoredCases([input]) && !caseDatabase)
			return undefined;
		const options = input.options;
		const rowsContext = searchInputContext(
			environment,
			input.uuid,
			"search_choice_rows",
		);
		if (
			searchChoiceExpressions(options).some(
				(expression) => !expressionLookupsCovered(expression, lookup),
			)
		)
			return undefined;
		const query = searchChoicePaths(options, (expression, slot) =>
			serializeWire(
				searchScreenTree(
					expression,
					slot === "search_choice_rows"
						? rowsContext
						: searchInputContext(environment, input.uuid, slot),
					session,
					lookup,
				),
				{ target: "preview" },
			),
		);
		const rowIds = instanceIds(query.rows);
		const needed = new Set(rowIds);
		const projected = new Set<string>();
		for (const path of [query.label, query.value, query.sort]) {
			for (const { id } of path.instances) {
				needed.add(id);
				if (isSearchChoiceFixture(id) && !rowIds.has(id)) projected.add(id);
			}
		}
		const declared = projectionDeclarations(environment, projected);
		const available = new Map(
			instancesFor(
				answers,
				needed,
				undefined,
				rowsContext.searchChoiceSuppliers,
			),
		);
		for (const [id, declaration] of declared ?? [])
			if (
				declaration !== searchChoiceFixtureSource(id) &&
				!(
					id === "locations" &&
					declaration === "jr://fixture/commtrack:locations"
				)
			)
				available.delete(id);
		const context = searchScreenEvalContext(available, session);
		const reads = projectChoices(
			evaluateRuntime(query.rows.text, context),
			context,
			{
				kind: "choice-rows",
				label: query.label.text,
				value: query.value.text,
				sort: query.sort.text,
				labelAsTranslationId: options.labelAsTranslationId,
			},
		);
		try {
			let step = reads.next();
			while (!step.done)
				step = reads.next(
					xpathToString(evaluateRuntime(step.value.source, step.value.context)),
				);
			return step.value;
		} catch (error) {
			if (!(error instanceof XPathNodesetCardinalityError)) throw error;
			throw new PreviewDataRefusal({
				kind: "ambiguous-search-choice",
				inputUuid: input.uuid,
				input: input.label || input.name,
			});
		}
	}
	const lookupData = environment.lookup;
	const sortColumnId = searchInputLookupSortColumnId(input.options);
	if (
		lookupData === undefined ||
		!lookupOptionsSourceCovered(input.options, lookupData, sortColumnId)
	) {
		return undefined;
	}
	const nodeset = serializeWire(
		lookupOptionsNodeset(input.options, {
			target: "preview",
			types: searchInputContext(
				environment,
				input.uuid,
				"search_input_options",
			),
			naming: lookupData.naming,
			instanceScope: "suite",
			bindings: { userPropertySlugs: previewUserPropertySlugMap(session) },
		}),
		{ target: "preview" },
	);
	const instances = instancesFor(answers, instanceIds(nodeset));
	return lookupChoicesFromNodeset(
		input.options,
		lookupData,
		evaluateRuntime(nodeset.text, searchScreenEvalContext(instances, session)),
		sortColumnId,
		true,
	);
}

/** The emitted shared owner expression normalizes XML whitespace to spaces. HQ splits its result on spaces. */
export function parseExcludedOwnerIds(value: string): readonly string[] {
	return [...new Set(value.split(/[ \t\r\n]+/).filter(Boolean))];
}
