"use server";

import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
	buildCaseTypeMap,
	CaseNotFoundError,
	ViewerTimeZoneUnreadableError,
} from "@/lib/case-store";
import { getCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import {
	beginEndpointCaseArguments,
	type EndpointArgumentAudience,
	modifyEndpointCaseArguments,
	type PreviewSelectionDraft,
	readEndpointCaseArguments,
	sealEndpointCaseArguments,
} from "@/lib/case-store/postgres/previewCaseSelections";
import { CaseSearchUnavailableError } from "@/lib/case-store/searchRequest";
import { workerLookupSchemas } from "@/lib/case-store/sql/compileLookup";
import { resolveViewerTimeZone } from "@/lib/case-store/sql/viewerTimeZone";
import {
	AppAccessError,
	resolveAuthorizedAppSnapshot,
} from "@/lib/db/appAccess";
import {
	entryPointRequirements,
	listIconSelectionModule,
} from "@/lib/doc/entryPointProjection";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	effectiveAppLocalization,
	effectiveCaseTypes,
	entryPointInventory,
	entrySelectionKey,
	matchSuppliedEntrySelections,
	menuRecordTypes,
	moduleFormsReadSearch,
	type SuppliedCaseCreation,
	suppliedCaseCreationSchema,
	type Uuid,
	uuidSchema,
} from "@/lib/domain";
import { CASE_SELECTION_MAXIMUM } from "@/lib/domain/caseSelectionLimits";
import { unreadableViewerTimeZoneMessage } from "@/lib/domain/deviceTimeZone";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { settledEditOf } from "@/lib/domain/settled";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { parentCaseConstraint } from "./caseSelectionNavigation";
import { readCaseDatabaseSnapshot } from "./engine/caseDataBindingHelpers";
import { reportUnexpectedActionError } from "./engine/caseDataBindingTelemetry";
import { inlineSearchResultCondition } from "./engine/completedSearchRequest";
import type { PreviewDataRefusalReason } from "./engine/dataRefusal";
import { SearchInputValuesError } from "./engine/dateRangeInputValidation";
import {
	entrySelectionsBefore,
	firstUnavailableBrowseDatum,
} from "./engine/endpointBrowseDatum";
import { retainEndpointCaseFixture } from "./engine/endpointCaseFixture";
import { caseListStepSession } from "./engine/entrySessionData";
import type { SealedPreviewSelection } from "./engine/formOpeningSnapshot";
import { previewLookupData } from "./engine/lookupEvaluation";
import {
	previewCaseStoreBindings,
	searchInputInstanceValues,
} from "./engine/runtimeBindings";
import {
	evaluateEndpointCaseFixtureFilters,
	SEARCH_CSQL_UNEVALUATED_MESSAGE,
} from "./engine/searchCsqlRuntime";
import { authoredInlineSearchOwnerIds } from "./engine/searchExpressionEvaluation";
import { serverPreviewDataRefusalOf } from "./engine/serverDataRefusal";
import {
	serverRecordsRead,
	serverSearchResults,
} from "./engine/serverSearchRead";
import {
	signAndroidEntryPointOpening,
	signReceiptRunTransition,
} from "./engine/signedFormOpening";
import { SurfacedDataRefusal } from "./engine/surfacedDataRefusal";
import { readPreviewLookup } from "./engine/workerLookupScope";
import {
	type CompletedFormSearch,
	formReadsSearchScore,
} from "./engine/xpathInstances";
import { prepareEntryPointLaunch } from "./entryPointLaunch";
import type {
	EntryPointLaunchResult,
	EntryPointLaunchSelection,
	EntryPointPreviewLaunch,
	EntryPointSelection,
	ListIconSource,
} from "./entryPointLaunchTypes";
import { previewMenuCaseContext, previewMenuSourceOf } from "./menuProjection";
import { evaluateInDeviceZone } from "./xpath/coreDays";

const endpointArgumentEdit = z.strictObject({
	appId: z.string().min(1),
	entryPointUuid: uuidSchema,
	moduleUuid: uuidSchema,
	run: uuidSchema,
	personaUuid: uuidSchema.optional(),
	expectedSeq: z.number().int().nonnegative(),
	device: z.unknown().optional(),
	edit: z.discriminatedUnion("kind", [
		z.strictObject({ kind: z.literal("begin") }),
		z.strictObject({
			kind: z.literal("append"),
			id: uuidSchema,
			editRevision: uuidSchema,
			caseIds: z.array(z.string().min(1)).min(1).max(100),
		}),
		z.strictObject({
			kind: z.literal("remove"),
			id: uuidSchema,
			editRevision: uuidSchema,
			ordinal: z.string().regex(/^[1-9][0-9]{0,17}$/),
		}),
	]),
});

class EndpointCaseArgumentsChanged extends Error {}

const entryCaseArgumentsChanged = {
	kind: "refused",
	message: "These case arguments changed. Open the link again to choose cases.",
} as const;

/** The several-case arguments' server draft no longer answers for this app,
 *  run or worker: the panel forgets the cases it lists for it. */
const endpointDraftChanged = {
	...entryCaseArgumentsChanged,
	reason: "arguments-changed",
} as const;

/** The edit did not reach the draft: the panel keeps the cases it lists. */
const endpointEditFailed = {
	kind: "refused",
	message: "We could not update these cases. Try again.",
} as const;

function caseArgumentAudience(
	context: Extract<AuthorizedPreviewContext, { kind: "ready" }>,
	doc: BlueprintDoc,
	args: { appId: string; moduleUuid: Uuid; run: Uuid; entryPointUuid: Uuid },
): EndpointArgumentAudience | undefined {
	if (!context.sessionId) return;
	return {
		app: args.appId,
		project: context.scope.projectId,
		actor: context.identity.actorUserId,
		worker: context.identity.ownerId,
		session: context.sessionId,
		run: args.run,
		module: args.moduleUuid,
		endpoint: args.entryPointUuid,
		blueprintDigest: canonicalJsonDigest(toPersistableDoc(doc)),
	};
}

export async function updateEndpointCaseArgumentsAction(
	input: z.input<typeof endpointArgumentEdit>,
) {
	const parsed = endpointArgumentEdit.safeParse(input);
	/* A request this panel cannot have sent says nothing about the draft: the
	 * cases it lists stay. */
	if (!parsed.success) return endpointEditFailed;
	const args = parsed.data;
	try {
		const context = await resolveAuthorizedPreviewContext({
			appId: args.appId,
			personaUuid: args.personaUuid,
			required: "view",
			loadBlueprint: true,
			device: args.device,
		});
		if (context.kind === "unauthenticated")
			return {
				kind: "refused",
				message: "Sign in to choose cases for this entry point.",
			} as const;
		if (context.kind !== "ready")
			return { kind: "refused", message: context.message } as const;
		if (
			!context.blueprint ||
			!context.sessionId ||
			context.baseSeq !== args.expectedSeq ||
			!previewPlatformRules(context.device.platform).severalCaseSelection
		)
			return endpointDraftChanged;
		const doc = context.blueprint;
		const endpoint = entryPointInventory(doc).find(
			(item) => item.entryPoint.uuid === args.entryPointUuid,
		);
		if (!endpoint) return endpointDraftChanged;
		const requirements = entryPointRequirements(doc, endpoint.target);
		const menu = menuWithInheritedCaseSettings(doc, args.moduleUuid);
		if (
			!requirements.available ||
			!menu?.caseType ||
			!requirements.requiredSelections.some(
				(row) =>
					row.moduleUuid === args.moduleUuid && row.cardinality === "multiple",
			)
		)
			return endpointDraftChanged;
		const audience = caseArgumentAudience(context, doc, args);
		if (!audience) return endpointDraftChanged;
		const db = await getCaseStoreDatabase();
		const edit = args.edit;
		const saved =
			edit.kind === "begin"
				? await beginEndpointCaseArguments(db, audience, CASE_SELECTION_MAXIMUM)
				: await modifyEndpointCaseArguments(
						db,
						audience,
						edit,
						edit,
						menuRecordTypes(menu.caseType, menu.caseListConfig),
					);
		return saved
			? {
					kind: "argument-selection" as const,
					selection: { appendedAt: undefined, ...saved },
				}
			: endpointDraftChanged;
	} catch (error) {
		/* A failure that rolled the edit back leaves the draft as the panel
		 * holds it, so the listed cases stay and the edit can be tried again. */
		if (error instanceof AppAccessError)
			return {
				kind: "refused",
				message: "App not found.",
			} as const;
		reportUnexpectedActionError("updateEndpointCaseArguments", error, {
			appId: args.appId,
		});
		return endpointEditFailed;
	}
}

const requestSchema = z.strictObject({
	appId: z.string().min(1),
	entryPointUuid: uuidSchema,
	personaUuid: uuidSchema.optional(),
	listIcon: z
		.strictObject({ moduleUuid: uuidSchema, columnUuid: uuidSchema })
		.optional(),
	listIconRun: z.uuid().optional(),
	viewerTimeZone: z.string().optional(),
	argumentRun: uuidSchema.optional(),
	expectedSeq: z.number().int().nonnegative(),
	creations: z.array(suppliedCaseCreationSchema).optional(),
	selections: z
		.array(
			z.union([
				z.strictObject({
					moduleUuid: uuidSchema,
					selectionUuid: uuidSchema.optional(),
					caseIds: z.array(z.string().min(1)).max(1000),
				}),
				z.strictObject({
					moduleUuid: uuidSchema,
					selectionUuid: uuidSchema.optional(),
					argumentDraft: z.strictObject({
						id: uuidSchema,
						editRevision: uuidSchema,
					}),
				}),
			]),
		)
		.max(100),
	/** The device Preview runs on; the context parses and checks it. */
	device: z.unknown().optional(),
});

export async function launchEntryPointAction(input: {
	appId: string;
	entryPointUuid: string;
	personaUuid?: string;
	listIcon?: ListIconSource;
	listIconRun?: string;
	viewerTimeZone?: string;
	argumentRun?: Uuid;
	expectedSeq: number;
	selections: readonly EntryPointLaunchSelection[];
	creations?: readonly SuppliedCaseCreation[];
	/** The device Preview runs on (`previewDevice.ts`), plain JSON. */
	device?: PreviewDevice;
}): Promise<EntryPointLaunchResult> {
	const parsed = requestSchema.safeParse(input);
	if (!parsed.success)
		return {
			kind: "refused",
			message: "Choose an entry point and its required cases, then try again.",
		};
	const args = parsed.data;
	const required = args.listIcon ? "edit" : "view";
	let claimCaseIds: readonly string[] | undefined;
	const argumentsChanged = () => ({
		...entryCaseArgumentsChanged,
		...(claimCaseIds && { claimCaseIds }),
	});
	try {
		/* The worker's zone, read once for every date this launch reads: an
		 * id Preview cannot read refuses the launch with what to change
		 * (`ViewerTimeZoneUnreadableError`), never reading in UTC. */
		const viewerZone = resolveViewerTimeZone(args.viewerTimeZone);
		const context = await resolveAuthorizedPreviewContext({
			appId: args.appId,
			personaUuid: args.personaUuid,
			required,
			loadBlueprint: true,
			device: args.device,
		});
		if (context.kind !== "ready")
			return {
				kind: "refused",
				message:
					context.kind === "unauthenticated"
						? "Sign in to test this entry point."
						: context.message,
			};
		const rules = previewPlatformRules(context.device.platform);
		if (!context.blueprint || context.baseSeq !== args.expectedSeq)
			return {
				kind: "refused",
				message: "The app changed. Wait for it to finish saving and try again.",
			};
		const doc = context.blueprint;
		const icon = args.listIcon;
		if (icon) {
			const column = doc.modules[icon.moduleUuid]?.caseListConfig?.columns.find(
				(candidate) => candidate.uuid === icon.columnUuid,
			);
			const [selected] = args.selections;
			if (
				!rules.caseListIconActions ||
				column?.kind !== "image-map" ||
				column.entryPointUuid !== args.entryPointUuid ||
				args.creations?.length ||
				args.selections.length !== 1 ||
				!("caseIds" in selected) ||
				selected.caseIds.length !== 1 ||
				listIconSelectionModule(doc, icon.moduleUuid, column) !==
					selected.moduleUuid
			)
				return {
					kind: "refused",
					message:
						"This icon's action changed. You can return to the list and try again.",
				};
		}
		const endpoint = entryPointInventory(doc).find(
			(item) => item.entryPoint.uuid === args.entryPointUuid,
		);
		const requirements =
			endpoint && entryPointRequirements(doc, endpoint.target);
		const fixtures =
			rules.entryPointRebuild === "every-step" && requirements?.available
				? requirements.caseFixtures
				: [];
		const argumentRun =
			args.argumentRun ??
			(fixtures.length ? uuidSchema.parse(randomUUID()) : undefined);
		const requiredSelections = requirements?.available
			? requirements.requiredSelections
			: undefined;
		const supplied =
			requiredSelections &&
			matchSuppliedEntrySelections(requiredSelections, args.selections);
		if (requiredSelections && !supplied) return argumentsChanged();
		const selections: EntryPointSelection[] = [];
		const pending: {
			audience: EndpointArgumentAudience;
			key: string;
			draft: PreviewSelectionDraft;
		}[] = [];
		for (const [index, argument] of (supplied ?? args.selections).entries()) {
			const requirement = requiredSelections?.[index];
			const selection = {
				...argument,
				selectionUuid: requirement?.selectionUuid,
			};
			const key = entrySelectionKey(selection);
			if ("caseIds" in selection) {
				selections.push(selection);
				if (
					argumentRun &&
					selection.caseIds.length > 0 &&
					fixtures.length > 0 &&
					requirement
				) {
					const audience = caseArgumentAudience(context, doc, {
						...args,
						moduleUuid: selection.moduleUuid,
						run: argumentRun,
					});
					if (!audience) return argumentsChanged();
					const db = await getCaseStoreDatabase();
					const draft = await beginEndpointCaseArguments(
						db,
						audience,
						selection.caseIds.length,
					);
					const menu = menuWithInheritedCaseSettings(doc, selection.moduleUuid);
					if (!draft || !menu?.caseType) return argumentsChanged();
					const selected = await modifyEndpointCaseArguments(
						db,
						audience,
						draft,
						{ kind: "append", caseIds: selection.caseIds },
						menuRecordTypes(menu.caseType, menu.caseListConfig),
					);
					if (!selected) return argumentsChanged();
					pending.push({ audience, key, draft: selected });
				}
				continue;
			}
			const draftChanged = () => ({
				...argumentsChanged(),
				reason: endpointDraftChanged.reason,
			});
			if (!args.argumentRun || icon || !rules.severalCaseSelection)
				return draftChanged();
			const audience = caseArgumentAudience(context, doc, {
				...args,
				moduleUuid: selection.moduleUuid,
				run: args.argumentRun,
			});
			if (!audience) return draftChanged();
			const db = await getCaseStoreDatabase();
			const rows = await db.transaction().execute((tx) =>
				readEndpointCaseArguments(
					tx,
					audience,
					{
						id: selection.argumentDraft.id,
						revision: selection.argumentDraft.editRevision,
					},
					"draft",
				),
			);
			if (!rows) return draftChanged();
			selections.push({
				moduleUuid: selection.moduleUuid,
				selectionUuid: selection.selectionUuid,
				caseIds: rows.map((row) => row.case_id),
			});
			pending.push({ audience, key, draft: selection.argumentDraft });
		}
		const tableIds = extractLookupReferenceTargets(doc).tableIds;
		const [database, lookupBundle] = await Promise.all([
			readCaseDatabaseSnapshot(context.store, {
				appId: args.appId,
				restoreScope: context.restoreScope,
			}),
			tableIds.length ? readPreviewLookup(context.scope, tableIds) : undefined,
		]);
		const lookup = lookupBundle && previewLookupData(lookupBundle);
		/* A chosen case the worker's restore does not hold, read with its
		 * direct index edges as a claim of it would deliver it: the exact rows
		 * of this app in the bound Project, so nothing else is read. */
		const held = new Set(database.rows.map((row) => row.case_id));
		const outside = [
			...new Set(
				[
					...selections.flatMap((selection) => selection.caseIds),
					...(args.creations ?? []).map((row) => row.caseId),
				].filter((caseId) => !held.has(caseId)),
			),
		];
		const notHeld = await readNotHeldCases(context, args.appId, outside);
		if (icon) {
			const caseId = selections[0].caseIds[0];
			const selected =
				database.rows.find((row) => row.case_id === caseId) ??
				notHeld.rows.find((row) => row.case_id === caseId);
			if (!selected || selected.status === "closed")
				return {
					kind: "refused",
					message:
						"This record has closed or left the list. You can refresh the list and try again.",
				};
		}
		const launchInput = {
			...args,
			selections,
			doc,
			database,
			notHeld: {
				rows: notHeld.rows.filter((row) => !held.has(row.case_id)),
				indices: notHeld.indices.filter((index) => !held.has(index.case_id)),
			},
			session: previewSessionValues(context.identity, context.device),
			lookup: lookup
				? { kind: "data" as const, data: lookup }
				: { kind: "idle" as const },
			rules,
		};
		const fixturesBySelection = new Map(
			fixtures.map((fixture) => [entrySelectionKey(fixture), fixture]),
		);
		const verifyBrowseDatums =
			rules.entryPointRebuild === "every-step" &&
			requirements?.available === true &&
			requirements.requiredSelections.some(
				(row) =>
					row.cardinality === "one" &&
					!fixturesBySelection.has(entrySelectionKey(row)),
			);
		const waitForClaim =
			rules.entryPointClaims === "posted" &&
			endpoint !== undefined &&
			!moduleFormsReadSearch(doc.modules[endpoint.target.moduleUuid]) &&
			selections.some((selection) =>
				selection.caseIds.some((caseId) => !held.has(caseId)),
			);
		// Web Apps can check menu and form visibility immediately, or
		// after the claim changes the worker's set of records.
		const prepare = (input: Parameters<typeof prepareEntryPointLaunch>[0]) =>
			evaluateInDeviceZone(viewerZone, () => prepareEntryPointLaunch(input));
		let result = prepare({
			...launchInput,
			...((waitForClaim || verifyBrowseDatums) && {
				waitForClaimBeforeVisibility: true,
			}),
			...(verifyBrowseDatums && { verifyParentInBrowseDatum: true }),
		});
		// Authorization and committed topology must still describe this result after
		// its device/lookup reads. A Project move or concurrent edit retires it.
		const current = await resolveAuthorizedAppSnapshot(
			args.appId,
			context.identity.actorUserId,
			required,
		);
		if (
			current.baseSeq !== args.expectedSeq ||
			current.projectId !== context.scope.projectId
		)
			return {
				kind: "refused",
				message:
					"The app changed while the entry point was loading. Try again.",
			};
		/* The claim stack precedes the navigation stack. A case remains claimed
		 * even when a later list, Search or display condition stops the link. */
		let rebuildDatabase = database;
		const postClaims = async (
			caseIds: readonly string[],
			saved?: ReadonlyMap<string, SealedPreviewSelection>,
		) => {
			if (
				rules.entryPointClaims !== "posted" ||
				!caseIds.length ||
				claimCaseIds
			)
				return;
			const endpointArguments = pending.flatMap(({ audience, key }) => {
				const ref = saved?.get(key);
				return ref ? [{ audience, id: ref.id, revision: ref.revision }] : [];
			});
			const staged = new Set(
				selections
					.filter((selection) => saved?.has(entrySelectionKey(selection)))
					.flatMap((selection) => selection.caseIds),
			);
			await context.store.claimCases({
				appId: args.appId,
				caseIds: caseIds.filter((caseId) => !staged.has(caseId)),
				endpointArguments,
				entryPointRestoreScope: context.restoreScope,
				expectedAppMutationSeq: args.expectedSeq,
			});
			claimCaseIds = caseIds;
			rebuildDatabase = await readCaseDatabaseSnapshot(context.store, {
				appId: args.appId,
				restoreScope: context.restoreScope,
			});
		};
		const checkBrowseDatums = async (
			ready: Extract<EntryPointLaunchResult, { kind: "ready" }>,
			only?: (typeof selections)[number],
		): Promise<EntryPointLaunchResult | undefined> => {
			if (!verifyBrowseDatums || !requirements?.available) return;
			const unavailable = await firstUnavailableBrowseDatum({
				context,
				appId: args.appId,
				doc,
				requirements,
				launch: ready.launch,
				database: rebuildDatabase,
				lookupBundle,
				timeZone: viewerZone,
				consider: (row) =>
					!fixturesBySelection.has(entrySelectionKey(row)) &&
					(!only || entrySelectionKey(row) === entrySelectionKey(only)),
			});
			if (!unavailable) return;
			if (icon)
				return {
					kind: "list-icon-stopped",
					caseId: unavailable.caseId,
					...(claimCaseIds && { claimCaseIds }),
				};
			const { requirement, before } = unavailable;
			return {
				...ready,
				launch: {
					...ready.launch,
					location: { kind: "cases", moduleUuid: requirement.moduleUuid },
					formTarget: undefined,
					menuSelections: before,
					firstMenuSelections:
						ready.launch.firstMenuSelections &&
						entrySelectionsBefore(
							ready.launch.firstMenuSelections,
							requirements.requiredSelections,
							requirement,
						),
					ignoreDisplayConditions: false,
				},
			};
		};
		if (
			result.kind === "ready" &&
			pending.length &&
			argumentRun &&
			requirements?.available
		) {
			const db = await getCaseStoreDatabase();
			const prepared = result.launch;
			const saved = await db.transaction().execute(async (tx) => {
				const refs = new Map<string, SealedPreviewSelection>();
				for (const { audience, draft, key } of pending) {
					const sealed = await sealEndpointCaseArguments(tx, audience, draft);
					if (!sealed) throw new EndpointCaseArgumentsChanged();
					refs.set(key, {
						...sealed,
						endpoint: audience.endpoint,
						sourceModule: audience.module,
					});
				}
				return refs;
			});
			await postClaims(result.claimCaseIds, saved);
			const completed: CompletedFormSearch[] = [];
			let searchRefusal: PreviewDataRefusalReason | undefined;
			for (const selection of selections) {
				const fixture = fixturesBySelection.get(entrySelectionKey(selection));
				if (!fixture) {
					const stopped = await checkBrowseDatums(result, selection);
					if (stopped) return stopped;
					continue;
				}
				const supplier = menuWithInheritedCaseSettings(
					doc,
					fixture.searchModuleUuid,
				);
				if (!supplier) return argumentsChanged();
				const before = entrySelectionsBefore(
					prepared.menuSelections,
					requirements.requiredSelections,
					fixture,
				);
				/* The records read below reads the case database through the
				 * app's effective case-type catalog, so it is asked of the
				 * document carrying that catalog. */
				const caseScope = settledEditOf(doc, (draft) => {
					draft.caseTypes = [...effectiveCaseTypes(doc)];
				});
				const schemas = buildCaseTypeMap(doc);
				const session = previewSessionValues(context.identity, context.device);
				const step = caseListStepSession(doc, fixture.searchModuleUuid, {
					menuSelections: before,
					caseDatabase: rebuildDatabase,
					session,
				});
				const list = supplier.caseListConfig;
				const query =
					list &&
					(await evaluateEndpointCaseFixtureFilters({
						doc,
						moduleUuid: fixture.searchModuleUuid,
						caseListConfig: list,
						viewerTimeZone: viewerZone,
						session,
						sessionData: step.data,
						caseDatabase: rebuildDatabase,
						lookup,
					}));
				if (list && !query)
					return {
						kind: "refused",
						message: SEARCH_CSQL_UNEVALUATED_MESSAGE,
						claimCaseIds,
					};
				const caseTypes = menuRecordTypes(fixture.caseType, list);
				const resumeAtSearch = (
					searchRecovery?: EntryPointPreviewLaunch["searchRecovery"],
				): EntryPointLaunchResult => ({
					kind: "ready",
					claimCaseIds: claimCaseIds ?? [],
					blankCaseIds: [],
					launch: {
						...prepared,
						location: { kind: "cases", moduleUuid: fixture.searchModuleUuid },
						formTarget: undefined,
						menuSelections: before,
						firstMenuSelections:
							prepared.firstMenuSelections &&
							entrySelectionsBefore(
								prepared.firstMenuSelections,
								requirements.requiredSelections,
								fixture,
							),
						ignoreDisplayConditions: false,
						searchRecovery,
					},
				});
				// The link checks this case before rebuilding the full Search.
				// Both the fixture and its owner clause use the worker's day.
				const authoredIds =
					fixture.cardinality === "one"
						? evaluateInDeviceZone(viewerZone, () =>
								authoredInlineSearchOwnerIds(supplier, session, {
									doc,
									moduleUuid: fixture.searchModuleUuid,
									lookup,
									sessionData: step.data,
									caseDatabase: rebuildDatabase,
								}),
							)
						: undefined;
				const initialFixture = await context.store.readEndpointCaseFixture({
					appId: args.appId,
					caseTypes: [...caseTypes, ...(query?.caseTypes ?? [])],
					caseIds: query?.caseIds ?? selection.caseIds,
					...(fixture.cardinality === "one" && {
						workerRestoreScope: context.restoreScope,
						scalarDatum: {
							caseType: fixture.caseType,
							additionalCaseTypes: caseTypes.slice(1),
							caseTypeSchemas: schemas,
							lookupTableSchemas:
								lookupBundle &&
								workerLookupSchemas(context.scope.projectId, lookupBundle),
							bindings: {
								...previewCaseStoreBindings(
									session,
									rules,
									[],
									new Map(),
									viewerZone,
								),
								chosenCaseIds: step.chosenCaseIds,
							},
							parentCases: parentCaseConstraint(
								doc,
								fixture.searchModuleUuid,
								previewMenuCaseContext(
									previewMenuSourceOf(doc),
									fixture.searchModuleUuid,
									before,
								).parentCase,
							),
							predicate: inlineSearchResultCondition(supplier, {
								caseType: fixture.caseType,
								authoredIds,
							}),
						},
					}),
				});
				if (
					fixture.cardinality === "one" &&
					!initialFixture.selectableIds?.includes(selection.caseIds[0])
				)
					return icon
						? {
								kind: "list-icon-stopped",
								caseId: selection.caseIds[0],
								...(claimCaseIds && { claimCaseIds }),
							}
						: resumeAtSearch();
				const locale = effectiveAppLocalization(doc.localization);
				const language = locale.languageOrder.find(
					(tag) => locale.wireCodes[tag] === context.device.appLanguage,
				);
				if (!language) return argumentsChanged();
				/* Web Apps rebuilds the link's Search through the menu's query
				 * step, whose screen reads its starting and hidden values as it
				 * opens. A refusal there (data the worker's device lacks) stops
				 * the link at that step: a form's place shows the refusal and
				 * the form never opens, and a list's own Search screen shows it
				 * as it opens. */
				const read = await serverRecordsRead(
					{
						appId: args.appId,
						projectId: context.scope.projectId,
						doc: caseScope,
						identity: context.identity,
						device: context.device,
						deviceCases: rebuildDatabase,
						lookup: lookupBundle ?? {
							projectRevision: "0",
							definitions: [],
							rowsByTable: new Map(),
						},
						language,
						timeZone: viewerZone,
						caseTypeSchemas: schemas,
						restoreScope: context.restoreScope,
						selections: before,
					},
					{
						moduleUuid: fixture.searchModuleUuid,
						completeForForm: true,
						endpointCaseIds: selection.caseIds,
					},
					() => new EndpointCaseArgumentsChanged(),
				).then(
					(worker) => ({ worker }) as const,
					(error: unknown) => {
						if (
							error instanceof SurfacedDataRefusal &&
							error.surface === "search"
						)
							return { refused: error.refusal.reason } as const;
						throw error;
					},
				);
				if ("refused" in read) {
					if (prepared.location.kind !== "form") return resumeAtSearch();
					searchRefusal = read.refused;
					break;
				}
				const { worker } = read;
				const readsScore =
					prepared.location.kind === "form" &&
					formReadsSearchScore(doc, prepared.location.formUuid);
				const snapshot = await serverSearchResults(
					context.store,
					worker.read,
					readsScore,
				);
				if (!snapshot)
					return {
						kind: "refused",
						message:
							worker.refusal ??
							Object.values(worker.search.errors)[0] ??
							"The Search from this link could not run.",
						claimCaseIds,
					};
				const selectable = new Set(snapshot.selectableIds);
				const unavailableCaseId = selection.caseIds.find(
					(caseId) => !selectable.has(caseId),
				);
				if (unavailableCaseId !== undefined) {
					if (icon)
						return {
							kind: "list-icon-stopped",
							caseId: unavailableCaseId,
							...(claimCaseIds && { claimCaseIds }),
						};
					return resumeAtSearch({
						moduleUuid: fixture.searchModuleUuid,
						state: {
							kind: "completed",
							attempt: 1,
							submission: `${argumentRun}-${fixture.moduleUuid}`,
							answers: Object.fromEntries(worker.search.inputValues),
							matchCount: snapshot.totalMatches,
							listsNoRow: true,
							unavailableEndpointCaseId: unavailableCaseId,
						},
					});
				}
				completed.push({
					menu: fixture.searchModuleUuid,
					submission: `${argumentRun}-${fixture.moduleUuid}`,
					answers: [
						...searchInputInstanceValues(
							supplier.caseListConfig?.searchInputs ?? [],
							worker.search.inputValues,
							{ opening: worker.search.defaultSearch },
						),
					],
					results: snapshot,
				});
			}
			if (completed.length)
				for (const { audience, key } of pending) {
					const ref = saved.get(key);
					if (!ref) continue;
					const fixtureDigest = await retainEndpointCaseFixture(
						audience,
						ref,
						completed,
					);
					saved.set(key, { ...ref, fixtureDigest });
				}
			const withSavedArguments = (choices: typeof prepared.menuSelections) =>
				Object.fromEntries(
					Object.entries(choices).map(([id, selection]) => {
						const ref = saved.get(selection.firstMenuSupplier ?? id);
						return [
							id,
							ref
								? {
										...selection,
										recordSelection: ref,
										recordSelectionCount: selection.cases.length,
									}
								: selection,
						];
					}),
				);
			const menuSelections = withSavedArguments(prepared.menuSelections);
			const location = prepared.location;
			const formTarget =
				location.kind === "form" &&
				(prepared.formTarget || searchRefusal) &&
				location.moduleUuid
					? {
							...(prepared.formTarget ?? { formUuid: location.formUuid }),
							recordSelection:
								menuSelections[location.moduleUuid]?.recordSelection,
							...(searchRefusal && { searchRefusal }),
						}
					: prepared.formTarget;
			result = {
				...result,
				launch: {
					...prepared,
					menuSelections,
					run: argumentRun,
					formTarget,
					firstMenuSelections:
						prepared.firstMenuSelections &&
						withSavedArguments(prepared.firstMenuSelections),
				},
			};
		} else if (result.kind === "ready") {
			await postClaims(result.claimCaseIds);
			const stopped = await checkBrowseDatums(result);
			if (stopped) return stopped;
		}
		if (result.kind === "ready" && (waitForClaim || verifyBrowseDatums)) {
			const visible = prepare({
				...launchInput,
				database: rebuildDatabase,
				...(verifyBrowseDatums && { verifyParentInBrowseDatum: true }),
			});
			if (visible.kind === "refused")
				return { ...visible, claimCaseIds: result.claimCaseIds };
		}
		const androidChoices =
			result.kind === "ready"
				? result.launch.formTarget?.entryChoices
				: undefined;
		const androidBlankIds =
			result.kind === "ready"
				? new Set(result.blankCaseIds)
				: new Set<string>();
		const blankChoices = androidChoices?.filter((choice) =>
			androidBlankIds.has(choice.caseId),
		);
		if (
			result.kind === "ready" &&
			rules.entryPointCaseNotHeld === "opens-blank" &&
			context.sessionId &&
			result.launch.location.kind === "form" &&
			androidChoices &&
			blankChoices?.length
		) {
			const { location } = result.launch;
			const run = uuidSchema.parse(argumentRun ?? randomUUID());
			const androidOpening = signAndroidEntryPointOpening(
				process.env.BETTER_AUTH_SECRET ?? "",
				{
					app: args.appId,
					project: context.scope.projectId,
					actor: context.identity.actorUserId,
					session: context.sessionId,
					worker: context.identity.ownerId,
					persona: context.identity.personaUuid ?? null,
					device: context.device,
					module: location.moduleUuid,
					form: location.formUuid,
					revision: args.expectedSeq,
					run,
				},
				{
					entryPoint: args.entryPointUuid,
					blankCaseIds: [
						...new Set(blankChoices.map((choice) => choice.caseId)),
					],
				},
				androidChoices.map(({ selectionUuid, caseId }) => ({
					selection: selectionUuid,
					caseId,
				})),
			);
			result = {
				...result,
				launch: { ...result.launch, run, androidOpening },
			};
		}
		if (
			result.kind === "ready" &&
			icon &&
			args.listIconRun &&
			context.sessionId &&
			result.launch.location.kind === "form"
		) {
			return {
				...result,
				launch: {
					...result.launch,
					receiptRunTransition: signReceiptRunTransition(
						process.env.BETTER_AUTH_SECRET ?? "",
						{
							app: args.appId,
							project: context.scope.projectId,
							actor: context.identity.actorUserId,
							session: context.sessionId,
							worker: context.identity.ownerId,
							persona: context.identity.personaUuid ?? null,
							device: context.device,
							form: result.launch.location.formUuid,
							revision: args.expectedSeq,
						},
						{ from: argumentRun ?? randomUUID(), to: args.listIconRun },
					),
				},
			};
		}
		return result;
	} catch (error) {
		if (error instanceof EndpointCaseArgumentsChanged)
			return argumentsChanged();
		if (error instanceof AppAccessError)
			return {
				kind: "refused",
				message:
					error.reason === "insufficient_role"
						? "In Web Apps this entry point claims the chosen cases for the worker, which writes to the app's case data, and a viewer of this Project can't write there. A Project admin can give you edit access, or you can try it running as Android."
						: "App not found.",
				claimCaseIds,
			};
		if (error instanceof CaseNotFoundError)
			return {
				kind: "refused",
				message:
					"One of the chosen cases was removed from the app's case data, so it can't be opened. Choose the cases again.",
				claimCaseIds,
			};
		if (
			error instanceof CaseSearchUnavailableError ||
			error instanceof SearchInputValuesError
		)
			return { kind: "refused", message: error.message, claimCaseIds };
		// A time zone the server cannot read: the dates the launch reads would
		// be read in some other zone, so the worker is told which zone.
		if (error instanceof ViewerTimeZoneUnreadableError)
			return {
				kind: "refused",
				message: unreadableViewerTimeZoneMessage(error.reported),
				claimCaseIds,
			};
		const dataRefusal = serverPreviewDataRefusalOf(error);
		if (dataRefusal)
			return { kind: "refused", message: dataRefusal.message, claimCaseIds };
		reportUnexpectedActionError("launchEntryPoint", error, {
			appId: args.appId,
		});
		return {
			kind: "refused",
			message: "We could not open this entry point. Try again.",
			claimCaseIds,
		};
	}
}

/** The chosen cases outside the worker's restore, with their index edges, as
 * a claim of each would put them on the device. */
async function readNotHeldCases(
	context: Extract<AuthorizedPreviewContext, { kind: "ready" }>,
	appId: string,
	caseIds: readonly string[],
): Promise<CaseDatabaseSnapshot> {
	if (caseIds.length === 0) return { rows: [], indices: [] };
	const wanted = new Set(caseIds);
	const patch = await context.store.readCaseDatabasePatch({ appId, caseIds });
	return {
		rows: patch.rows.filter((row) => wanted.has(row.case_id)),
		indices: patch.indices.filter((index) => wanted.has(index.case_id)),
	};
}

/**
 * The Project's open cases of a case type that the worker's restore does not
 * hold, 50 a page: HQ's search population less the worker's restore closure,
 * paged and counted in one statement each. An entry point's case picker
 * offers them under the worker's own cases, so an author can see what each
 * platform does with a case the worker's phone lacks.
 */
export async function loadEntryPointOtherCasesAction(input: {
	appId: string;
	caseType: string;
	personaUuid?: string;
	parentCase?: ParentCaseSelection;
	page: { offset: number; limit: number };
	device?: PreviewDevice;
}): Promise<LoadCasesResult> {
	try {
		const context = await resolveAuthorizedPreviewContext({
			appId: input.appId,
			personaUuid: input.personaUuid,
			required: "view",
			loadBlueprint: true,
			device: input.device,
		});
		if (context.kind !== "ready") return context;
		return await readCases(context.store, {
			appId: input.appId,
			caseType: input.caseType,
			reading: SEARCH_READING,
			tileGrouping: "flat",
			parentCase: input.parentCase,
			page: input.page,
			searchPopulation: {
				heldBy: context.restoreScope,
				onlyOutsideRestore: true,
			},
		});
	} catch (error) {
		if (error instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		reportUnexpectedActionError("loadEntryPointOtherCases", error, {
			appId: input.appId,
		});
		return {
			kind: "error",
			message: "We couldn't load these cases. Try again.",
		};
	}
}

import { SEARCH_READING } from "@/lib/domain/expression/temporalType";
import { readCases } from "./engine/caseDataBindingHelpers";
import type {
	LoadCasesResult,
	ParentCaseSelection,
} from "./engine/caseDataBindingTypes";
import { previewSessionValues } from "./engine/identity";
import {
	type AuthorizedPreviewContext,
	resolveAuthorizedPreviewContext,
} from "./engine/previewAuthorization";
import type { PreviewDevice } from "./engine/previewDevice";
import type { CaseDatabaseSnapshot } from "./engine/xpathInstances";
import { previewPlatformRules } from "./platform";
