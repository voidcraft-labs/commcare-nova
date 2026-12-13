import { uuidSchema as workerUuidSchema } from "@/lib/domain/uuid";
import {
	readSearchAnswerKey,
	searchDraftKey,
	searchDraftPart,
} from "@/lib/preview/engine/searchDraftKeys";
import { lookupAgentScope } from "../tools/shared/lookupScope";
import "server-only";
import { randomUUID } from "node:crypto";
import { getAuthDb } from "@/lib/auth/db";
import { roleAllowsApp } from "@/lib/auth/projectRoles";
import {
	buildCaseTypeMap,
	type CaseStore,
	type RestoreScope,
	withProjectContext,
} from "@/lib/case-store";
import { resolveAppScope } from "@/lib/db/appAccess";
import { projectRoleFor } from "@/lib/db/projectMembership";
import { previewProjectSpaceFor } from "@/lib/deployment/previewSpace";
import { readWorkerLookupProjection } from "@/lib/deployment/workerLookupProjection";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	moduleFormsReadSearch,
	moduleUuidOfForm,
	type SearchInputDef,
} from "@/lib/domain";
import {
	type LanguageTag,
	resolveAppLanguage,
} from "@/lib/domain/localization";
import { declaredPlatforms, type Platform } from "@/lib/domain/platforms";
import { LookupError } from "@/lib/lookup/errors";
import { viewerTimeZone } from "@/lib/preview/engine/caseDataBindingClient";
import { readCases } from "@/lib/preview/engine/caseDataBindingHelpers";
import { previewDataRefusalSubject } from "@/lib/preview/engine/dataRefusal";
import { dateRangeInputErrors } from "@/lib/preview/engine/dateRangeInputValidation";
import { entrySessionData } from "@/lib/preview/engine/entrySessionData";
import { FormEvaluationInputError } from "@/lib/preview/engine/evaluateForm";
import {
	type EvaluationScenario,
	evaluationScenarioCases,
} from "@/lib/preview/engine/evaluationScenario";
import {
	appReadsPlaces,
	appReadsWorkerGroups,
} from "@/lib/preview/engine/expressionCaseReads";
import type {
	FormEvaluationContext,
	FormEvaluationInput,
} from "@/lib/preview/engine/formEvaluationTypes";
import {
	previewAsMe,
	previewAsPersona,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import { openingRecordChoices } from "@/lib/preview/engine/namedFormOpeningRecords";
import {
	previewAppLanguage,
	serverPreviewDevice,
} from "@/lib/preview/engine/previewDevice";
import { searchInputInstanceValues } from "@/lib/preview/engine/runtimeBindings";
import {
	openSearchRunState,
	searchForBlankAnswerRefusal,
	searchInputAnswerKeys,
	undrawnSearchAnswerRefusal,
	withHiddenValues,
} from "@/lib/preview/engine/searchRunState";
import { serverPreviewDataRefusalOf } from "@/lib/preview/engine/serverDataRefusal";
import {
	serverRecordsRead,
	serverSearchResults,
} from "@/lib/preview/engine/serverSearchRead";
import { SurfacedDataRefusal } from "@/lib/preview/engine/surfacedDataRefusal";
import { workerLocationFixture } from "@/lib/preview/engine/workerLocationFixture";
import { readPreviewLookup } from "@/lib/preview/engine/workerLookupScope";
import {
	type CaseDatabaseSnapshot,
	formReadsSearchScore,
	formSearchReads,
} from "@/lib/preview/engine/xpathInstances";
import {
	effectivePreviewPlatform,
	platformUnavailableSentence,
	previewPlatformRules,
} from "@/lib/preview/platform";
import { dataRefusalCopy } from "@/lib/preview/runtimeMessages";
import type { ToolInvocationContext } from "../workspace/types";

/** The form a check runs, which decides whether it needs a search's results. */
interface EvaluatedForm
	extends Pick<FormEvaluationInput, "formUuid" | "caseIds" | "openingRecords"> {
	readonly language?: LanguageTag;
	/** Values from the preceding Search; absent presses Search with defaults. */
	readonly searchAnswers?: readonly { name: string; value: string }[];
}

/** Capture real, authorized data without Preview's usercase or schema writes.
 * An unpublished workspace has no case rows or places; Project lookup data is
 * still real. The worker's places come with their cases, and a form that reads
 * what its module's search found gets that search, run over the Project's
 * records as Preview runs it. */
export async function loadFormEvaluationContext(
	ctx: ToolInvocationContext,
	personaUuid?: string,
	scenario?: EvaluationScenario,
	form?: EvaluatedForm,
	/** Where the check runs; absent, the platform the app previews on by
	 *  default (Web Apps when it runs on both, else its only platform). */
	platform?: Platform,
): Promise<FormEvaluationContext> {
	async function authorize() {
		if (ctx.appId) {
			const access = await resolveAppScope(ctx.appId, ctx.userId, "view");
			if (access.projectId !== ctx.projectId)
				throw new FormEvaluationInputError(
					"The app moved to another Project. Reload it before evaluating.",
				);
			return access.role;
		}
		const role = await projectRoleFor(ctx.userId, ctx.projectId);
		if (!role || !roleAllowsApp(role, "view"))
			throw new FormEvaluationInputError(
				"Project access is no longer available.",
			);
		return role;
	}
	const role = await authorize();
	const db = await getAuthDb();
	const user = await db
		.selectFrom("auth_user")
		.select(["id", "name", "email"])
		.where("id", "=", ctx.userId)
		.executeTakeFirst();
	if (!user)
		throw new FormEvaluationInputError("The authoring account is unavailable.");
	const doc = ctx.snapshot.doc;
	/* The check runs on one platform the app declares. A check has no
	 * browser window: Android's id is fresh per call and Web Apps' window is
	 * 1280 wide. */
	const declared = declaredPlatforms(doc);
	if (platform !== undefined && !declared.includes(platform))
		throw new FormEvaluationInputError(
			platformUnavailableSentence(platform, "the form"),
		);
	const device = serverPreviewDevice({
		platform: effectivePreviewPlatform(declared, platform),
		appLanguage: previewAppLanguage(doc.localization, form?.language),
	});
	const projectSpace = ctx.appId
		? await previewProjectSpaceFor({
				appId: ctx.appId,
				projectId: ctx.projectId,
				actorUserId: ctx.userId,
				role,
			})
		: null;
	const persona =
		personaUuid === undefined ? undefined : doc.personas?.[personaUuid];
	if (personaUuid !== undefined && !persona)
		throw new FormEvaluationInputError("The selected worker is unavailable.");
	const identity = persona
		? previewAsPersona(user, persona, doc, projectSpace)
		: previewAsMe(user, doc, projectSpace);
	if (!identity)
		throw new FormEvaluationInputError("Worker identity is unavailable.");
	let cases: CaseDatabaseSnapshot = scenario
		? evaluationScenarioCases(doc, identity.ownerId, scenario)
		: { rows: [], indices: [] };
	const store =
		ctx.appId && scenario === undefined
			? await withProjectContext(ctx.projectId, ctx.userId, identity.ownerId)
			: undefined;
	const tableIds = extractLookupReferenceTargets(doc).tableIds;
	const needsGroups = appReadsWorkerGroups(doc);
	const scope = { projectId: ctx.projectId, actorId: ctx.userId, role };
	const { workerData, lookup } = await (async () => {
		const workerData =
			ctx.appId && (tableIds.length || store || needsGroups)
				? await readWorkerLookupProjection(
						{
							scope: {
								appId: ctx.appId,
								projectId: ctx.projectId,
								actorUserId: ctx.userId,
							},
							grant: ctx.dataGrant ?? {
								kind: "architect",
								authority: lookupAgentScope(ctx),
							},
							personaUuid: workerUuidSchema.optional().parse(personaUuid),
						},
						tableIds,
						Boolean(store) || needsGroups,
					)
				: undefined;
		const lookup = workerData ?? (await readPreviewLookup(scope, tableIds));
		return { workerData, lookup };
	})().catch((error: unknown) => {
		if (error instanceof LookupError && error.code === "storage_limit")
			throw new FormEvaluationInputError(error.message);
		throw error;
	});
	const restoreScope = workerData?.groupScope;
	if (ctx.appId && store && restoreScope)
		cases = await store.readDeviceCaseDatabase({
			appId: ctx.appId,
			restoreScope,
		});
	if (restoreScope && needsGroups)
		cases = { ...cases, workerGroups: restoreScope.groups };
	// The places are the organization's, real in a scenario as lookup data
	// is, and loaded for an app whose forms read them, as Preview loads them.
	if (ctx.appId && appReadsPlaces(doc))
		cases = {
			...cases,
			locations: await workerLocationFixture(
				ctx.appId,
				doc,
				identity.personaUuid,
			),
		};
	const search =
		form === undefined
			? {}
			: await formSearchContext(doc, form, {
					appId: ctx.appId ?? undefined,
					projectId: ctx.projectId,
					identity,
					device,
					cases,
					lookup,
					store,
					restoreScope,
					scenario: scenario !== undefined,
				});
	const selected = form && openingRecordChoices(doc, form, { cases });
	const verifiedEntry =
		form && selected && selected.entryChoices.length > 0
			? await verifyNamedOpeningChoices(doc, form, selected.entryChoices, {
					appId: ctx.appId ?? undefined,
					projectId: ctx.projectId,
					identity,
					device,
					cases,
					lookup,
					...search,
					store:
						store ??
						(await withProjectContext(
							ctx.projectId,
							ctx.userId,
							identity.ownerId,
						)),
					restoreScope,
					scenario: scenario !== undefined,
				})
			: undefined;
	await authorize();
	return {
		identity,
		device,
		cases,
		lookup,
		...search,
		...(verifiedEntry && { checkedOpening: verifiedEntry }),
		...(ctx.appId && { session: { appId: ctx.appId, menuSelections: {} } }),
	};
}

/** Replay the manual picks in opening order. The same Postgres list reader
 * used by app tests decides membership, including filters and named links. */
async function verifyNamedOpeningChoices(
	doc: BlueprintDoc,
	form: EvaluatedForm,
	choices: readonly import("@/lib/session/types").PreviewEntryChoice[],
	world: Pick<
		FormEvaluationContext,
		"identity" | "device" | "cases" | "lookup" | "searchResults"
	> & {
		readonly appId?: string;
		readonly projectId: string;
		readonly store: CaseStore;
		readonly restoreScope?: RestoreScope;
		readonly scenario: boolean;
	},
) {
	const language = resolveAppLanguage(doc.localization, form.language);
	const restoreScope = world.restoreScope ?? {
		ownerIds: [world.identity.ownerId],
	};
	const caseTypes = buildCaseTypeMap(doc);
	const entryKey = randomUUID();
	// Scenario rows are a read-only overlay in an empty app partition.
	const readAppId = world.scenario ? randomUUID() : (world.appId ?? doc.appId);
	const scenarioCases = world.scenario
		? {
				...world.cases,
				rows: world.cases.rows.map((row) => ({ ...row, app_id: readAppId })),
			}
		: undefined;
	const session = previewSessionValues(world.identity, world.device);
	const accepted: (typeof choices)[number][] = [];
	const remaining = new Map(
		choices.map((choice) => [choice.selectionUuid, choice]),
	);
	let heldEntryValues: Readonly<Record<string, string>> | undefined;
	while (remaining.size > 0) {
		try {
			const reached = entrySessionData(doc, form.formUuid, {
				appId: world.appId,
				entryKey,
				boundCases: [],
				entryChoices: accepted,
				heldEntryValues,
				menuSelections: {},
				caseDatabase: world.cases,
				lookupData: previewLookupData(world.lookup),
				searchResults: world.searchResults,
				session,
			});
			heldEntryValues = reached.resolvedEntryValues ?? heldEntryValues;
			const next = reached.nextSelection;
			const choice = next && remaining.get(next.selectionUuid);
			if (!next || !choice)
				throw new FormEvaluationInputError(
					next
						? `Name a record for “${next.name}” before its later choices.`
						: "This entry does not offer the remaining record choices.",
				);
			const unavailable = () =>
				new FormEvaluationInputError(
					`The record named for “${next.name}” is unavailable on that list for this worker.`,
				);
			const records = await serverRecordsRead(
				{
					doc: { ...doc, caseTypes: doc.caseTypes ?? [] },
					language,
					appId: readAppId,
					projectId: world.projectId,
					identity: world.identity,
					device: world.device,
					deviceCases: world.cases,
					lookup: world.lookup,
					caseTypeSchemas: caseTypes,
					timeZone: viewerTimeZone(),
					restoreScope,
					selections: {},
				},
				{
					moduleUuid: next.moduleUuid,
					formEntry: {
						chosenCaseIds: next.chosenCaseIds,
						sessionData: reached.data,
						under: next.under,
					},
				},
				unavailable,
			);
			if (!records.read) throw unavailable();
			const result = await readCases(world.store, {
				...records.read,
				caseIds: [choice.caseId],
				datumOrder: true,
				...(scenarioCases && { deviceCasePatch: scenarioCases }),
			});
			if (result.kind !== "rows" || result.rows.length !== 1)
				throw unavailable();
			accepted.push(choice);
			remaining.delete(choice.selectionUuid);
		} catch (error) {
			throw searchRefusalInputError(
				error,
				language,
				world.identity.personaUuid === undefined
					? undefined
					: doc.personas?.[world.identity.personaUuid]?.name,
				world.lookup,
			);
		}
	}
	return { entryKey, ...(heldEntryValues && { heldEntryValues }) };
}

/** Only a worker's public endpoints belong in an author-supplied range. A
 * completed query has its own trusted answer representation. */
function checkSuppliedSearchAnswers(
	form: EvaluatedForm,
	fields: readonly SearchInputDef[],
	device: FormEvaluationContext["device"],
): ReadonlyMap<string, string> | undefined {
	if (!form.searchAnswers) return;
	const fieldNames = new Set(fields.map(({ name }) => name));
	const values = new Map<string, string>();
	for (const { name: suppliedName, value } of form.searchAnswers) {
		const name = readSearchAnswerKey(suppliedName, fieldNames);
		if (values.has(name))
			throw new FormEvaluationInputError(
				`Supply each Search answer once. ${suppliedName} appears more than once.`,
			);
		values.set(name, value);
	}
	const rangeNames = new Set(
		fields
			.filter((field) => field.kind !== "hidden" && field.type === "date-range")
			.map((field) => field.name),
	);
	if (
		[...values.keys()].some((name) => {
			const draft = searchDraftPart(name);
			return (
				draft?.part === "starting" ||
				draft?.part === "opening" ||
				rangeNames.has(name)
			);
		})
	)
		throw new FormEvaluationInputError(
			"For a date range, supply each endpoint once as name:from and name:to.",
		);
	const hiddenNames = new Set(
		fields.filter((field) => field.kind === "hidden").map(({ name }) => name),
	);
	const rules = previewPlatformRules(device.platform);
	const allowed = searchInputAnswerKeys(fields, rules);
	for (const [key, value] of values) {
		const blankRefusal = searchForBlankAnswerRefusal(fields, rules, key, value);
		if (blankRefusal !== undefined)
			throw new FormEvaluationInputError(blankRefusal);
		const undrawn = undrawnSearchAnswerRefusal(fields, rules, key);
		if (undrawn !== undefined) throw new FormEvaluationInputError(undrawn);
		if (rules.hiddenSearchField !== "editable" && hiddenNames.has(key))
			throw new FormEvaluationInputError(
				`Search answer ${key} is a hidden value: the search works it out when the worker searches, and the form reads that value. Leave it out of searchAnswers.`,
			);
		if (!allowed.has(key))
			throw new FormEvaluationInputError(
				`Search answer ${key} is unavailable. Use a visible Search field name or its two date endpoints.`,
			);
	}
	for (const name of rangeNames) {
		if (
			values.has(searchDraftKey(name, "from")) !==
			values.has(searchDraftKey(name, "to"))
		)
			throw new FormEvaluationInputError(
				`For ${name}, supply both ${name}:from and ${name}:to, or leave both out.`,
			);
	}
	const [error] = dateRangeInputErrors(fields, values).values();
	if (error)
		throw new FormEvaluationInputError(
			`${error}. Supply both dates as YYYY-MM-DD, with the start on or before the end.`,
		);
	return values;
}

/**
 * The Search answers a form of a menu whose forms read the search reads: the
 * answers the check supplies (`FormEvaluationInput.searchAnswers`), or, where
 * it supplies none, each Search field's starting value, as the Search screen
 * fills its prompts and as Web Apps rebuilds a form opened with no search
 * behind it (`RemoteQuerySessionManager.initUserAnswers`). Web Apps supplies the hidden defaults.
 * Android permits a worker to replace or clear them. A
 * form of any other module reads none.
 */
export function formsReadSearchFormAnswers(
	doc: BlueprintDoc,
	form: EvaluatedForm,
	world: Pick<
		FormEvaluationContext,
		"identity" | "device" | "cases" | "lookup"
	>,
): readonly { name: string; value: string }[] | undefined {
	const moduleUuid = moduleUuidOfForm(doc, form.formUuid);
	const module = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
	const supplied = checkSuppliedSearchAnswers(
		form,
		module?.caseListConfig?.searchInputs ?? [],
		world.device,
	);
	if (
		moduleUuid === undefined ||
		module === undefined ||
		!moduleFormsReadSearch(module)
	)
		return undefined;
	/* The form is reached only through its menu's Search screen, which opens
	 * as Preview opens it (`openSearchRunState`, which Preview's form screen
	 * reaches through `caseListRegistration.ts::readFormSearchAnswers`): a
	 * starting value, hidden value, required condition or check that reads
	 * data the worker's device lacks stops the search before the form, with
	 * answers supplied or not. None of those slots can read a session datum
	 * (`lib/domain/expression/context.ts::slotContext` gives datum supplies
	 * only to the case list filter and an advanced field's condition), so
	 * the screen opens over no case list step's datums. */
	let defaults: ReturnType<typeof openSearchRunState>["defaults"];
	let hidden: ReturnType<typeof openSearchRunState>["defaults"];
	try {
		const opened = openSearchRunState(
			moduleUuid,
			module.caseListConfig?.searchInputs ?? [],
			previewSessionValues(world.identity, world.device),
			{
				doc,
				moduleUuid,
				lookup: previewLookupData(world.lookup),
				caseDatabase: world.cases,
			},
		);
		defaults = opened.defaults;
		/* The device seeds each hidden prompt's value as it builds the Search
		 * screen (`RemoteQuerySessionManager.initUserAnswers`), so the form
		 * reads it whatever the worker answered. */
		hidden = opened.resolveHidden();
	} catch (error) {
		throw searchRefusalInputError(
			error,
			resolveAppLanguage(doc.localization, form.language),
			world.identity.personaUuid === undefined
				? undefined
				: doc.personas?.[world.identity.personaUuid]?.name,
			world.lookup,
		);
	}
	const answered = supplied ?? defaults;
	const unedited = new Map(hidden);
	if (
		previewPlatformRules(world.device.platform).hiddenSearchField ===
			"editable" &&
		form.searchAnswers !== undefined
	) {
		for (const field of module.caseListConfig?.searchInputs ?? []) {
			const start = defaults.get(field.name);
			if (
				field.kind === "hidden" &&
				start !== undefined &&
				!answered.has(field.name)
			)
				unedited.set(field.name, start);
		}
	}
	return [...withHiddenValues(answered, unedited)].map(([name, value]) => ({
		name,
		value,
	}));
}

/**
 * A read of data the worker's device lacks (a place key of a worker assigned
 * nowhere) stops the search on a phone, or the case list where the Search
 * action's condition read it (`surfacedDataRefusal.ts`): the check says so in
 * the words Preview shows it in. Every other error is returned as it is, to
 * be thrown.
 */
function searchRefusalInputError(
	error: unknown,
	language: ReturnType<typeof resolveAppLanguage>,
	worker: string | undefined,
	lookup: FormEvaluationContext["lookup"],
): unknown {
	const surfaced = error instanceof SurfacedDataRefusal ? error : undefined;
	const refused = surfaced?.refusal ?? serverPreviewDataRefusalOf(error);
	if (refused === undefined) return error;
	const copy = dataRefusalCopy(
		language,
		surfaced?.surface ?? "search",
		previewDataRefusalSubject(refused.reason, previewLookupData(lookup)),
		worker === undefined ? {} : { worker },
	);
	return new FormEvaluationInputError(`${copy.title}. ${copy.body}`);
}

/**
 * What the search of the form's module found, for a form that reads it
 * (`results:inline`): the module's search run with the given answers, or
 * Search pressed with its defaults, over the Project's open records and
 * capped as Preview's read is (`serverSearchRead.ts`). A device reaches such a
 * form only through that search, so a form that does not read it needs none.
 */
export async function formSearchContext(
	doc: BlueprintDoc,
	form: EvaluatedForm,
	world: {
		readonly appId: string | undefined;
		readonly projectId: string;
		readonly identity: FormEvaluationContext["identity"];
		readonly device: FormEvaluationContext["device"];
		readonly cases: CaseDatabaseSnapshot;
		readonly lookup: FormEvaluationContext["lookup"];
		readonly store: CaseStore | undefined;
		readonly restoreScope: RestoreScope | undefined;
		readonly scenario: boolean;
	},
): Promise<Pick<FormEvaluationContext, "searchAnswers" | "searchResults">> {
	const moduleUuid = moduleUuidOfForm(doc, form.formUuid);
	const module = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
	const projected = (values: ReadonlyMap<string, string>, opening: boolean) =>
		Array.from(
			searchInputInstanceValues(
				module?.caseListConfig?.searchInputs ?? [],
				values,
				{ opening },
			),
			([name, value]) => ({ name, value }),
		);
	if (
		moduleUuid === undefined ||
		!module ||
		!moduleFormsReadSearch(module) ||
		!formSearchReads(doc, form.formUuid, moduleUuid).get(moduleUuid)
			?.readsResults
	) {
		const answers = formsReadSearchFormAnswers(doc, form, world);
		if (answers === undefined) return {};
		return {
			searchAnswers: projected(
				new Map(answers.map(({ name, value }) => [name, value])),
				form.searchAnswers === undefined,
			),
		};
	}
	checkSuppliedSearchAnswers(
		form,
		module.caseListConfig?.searchInputs ?? [],
		world.device,
	);
	if (world.scenario)
		throw new FormEvaluationInputError(
			"This form reads what its module's search found, and test records give the search nothing to run over. Leave out the scenario to search the app's records, or start an app test that runs the search before opening the form.",
		);
	const searchWorld = {
		doc: { ...doc, caseTypes: doc.caseTypes ?? [] },
		language: resolveAppLanguage(doc.localization, form.language),
		appId: world.appId ?? doc.appId,
		projectId: world.projectId,
		identity: world.identity,
		device: world.device,
		deviceCases: world.cases,
		lookup: world.lookup,
		caseTypeSchemas: buildCaseTypeMap(doc),
		timeZone: viewerTimeZone(),
		restoreScope: world.restoreScope ?? { ownerIds: [] },
		selections: {},
	};
	const refuse = (reason: "no-record-list" | "parent-required") =>
		new FormEvaluationInputError(
			reason === "parent-required"
				? "This form's search reads the records of a parent chosen before it, which a form check cannot choose. Start an app test to choose the parent and run the search."
				: "This form's menu has no record list to search.",
		);
	const refusing = async <T>(run: () => Promise<T>): Promise<T> => {
		try {
			return await run();
		} catch (error) {
			throw searchRefusalInputError(
				error,
				searchWorld.language,
				world.identity.personaUuid === undefined
					? undefined
					: doc.personas?.[world.identity.personaUuid]?.name,
				world.lookup,
			);
		}
	};
	// A single query manager supplies both its submitted answers and its
	// Results. An automatic search keeps Core's initial answers; a visible
	// screen sends what its worker can see and change.
	const { search, read, refusal } = await refusing(() =>
		serverRecordsRead(
			searchWorld,
			{
				moduleUuid,
				completeForForm: true,
				answers: form.searchAnswers,
			},
			refuse,
		),
	);
	if (!search.relevant)
		throw new FormEvaluationInputError(
			"This form reads what its module's search found, but the module's Search action is hidden for this worker. You can choose a worker who sees Search or change its display condition.",
		);
	const [firstError] = Object.values(search.errors);
	if (firstError !== undefined)
		throw new FormEvaluationInputError(
			`The search before this form did not pass its checks: ${firstError} Supply searchAnswers the search accepts.`,
		);
	if (refusal !== undefined) throw new FormEvaluationInputError(refusal);
	if (!search.hasSubmitted || search.submitted === undefined)
		throw new FormEvaluationInputError(
			"The search before this form did not complete. Supply answers for each of its required inputs.",
		);
	const searchAnswers = projected(search.inputValues, search.defaultSearch);
	/* An unpublished workspace has no records, so its search finds none. */
	if (world.store === undefined)
		return {
			searchAnswers,
			searchResults: { rows: [], totalMatches: 0 },
		};
	const { store } = world;
	const found = await refusing(() =>
		serverSearchResults(store, read, formReadsSearchScore(doc, form.formUuid)),
	);
	if (found === undefined)
		throw new FormEvaluationInputError(
			"The search before this form did not complete. Supply searchAnswers for each of its required inputs.",
		);
	return { searchAnswers, searchResults: found };
}
