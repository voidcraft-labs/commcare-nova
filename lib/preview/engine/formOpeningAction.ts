"use server";

import { z } from "zod";
import { buildCaseTypeMap } from "@/lib/case-store";
import { readAliasLinkWitnesses } from "@/lib/case-store/aliasLinkWitness";
import { FlatClosePayloadTooLargeError } from "@/lib/case-store/flatCloseBudget";
import { getCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import {
	type PreviewSelectionAudience,
	readSealedPreviewSelection,
} from "@/lib/case-store/postgres/previewCaseSelections";
import { CaseSearchUnavailableError } from "@/lib/case-store/searchRequest";
import { firstMenuSuppliesForm } from "@/lib/commcare/formLinkProjection";
import { readAndroidPreviewCallout } from "@/lib/db/androidPreviewCallouts";
import { AppAccessError } from "@/lib/db/appAccess";
import { entryPointRequirements } from "@/lib/doc/entryPointProjection";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import {
	afterEmptySearchRegistrationFormOf,
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	type CaseListConfig,
	caseListRegistrationReturnOf,
	caseSelectionCanFlowBetweenModules,
	caseSelectionMaximum,
	creationLaunchSchema,
	effectiveAppLocalization,
	effectiveCaseSearchConfig,
	entryPointByUuid,
	entryPointInventory,
	formLinkEntries,
	menuOffersRecordType,
	moduleFormsReadSearch,
	moduleOwnFormsReadSearch,
	resolveFormLinkTarget,
	suppliedCreationIssue,
	type Uuid,
} from "@/lib/domain";
import {
	formCaseSelections,
	menuEntriesAreAdvanced,
	ownFormChoice,
} from "@/lib/domain/advancedEntryDatums";
import { authoredBoundedFlatSelection } from "@/lib/domain/boundedFlatClose";
import { calloutCommandSchema } from "@/lib/domain/calloutCommand";
import { normalizeCaseScalarTextValue } from "@/lib/domain/caseScalarText";
import { CASE_SELECTION_MAXIMUM } from "@/lib/domain/caseSelectionLimits";
import {
	resolveDeviceTimeZone,
	unknownDeviceTimeZoneMessage,
} from "@/lib/domain/deviceTimeZone";
import { formStructure } from "@/lib/domain/expression/formStructure";
import { drawsPerCaseRowCheck } from "@/lib/domain/expression/vocabulary/caseRowDraws";
import {
	entrySelectionSettings,
	formContentUuid,
} from "@/lib/domain/formEntryCases";
import {
	menuWithInheritedCaseSettings,
	routeContainsForm,
} from "@/lib/domain/listedForms";
import { effectivePostSubmit, moduleUuidOfForm } from "@/lib/domain/postSubmit";
import { settledEditOf } from "@/lib/domain/settled";
import { uuidSchema } from "@/lib/domain/uuid";
import { getLookupDefinitions } from "@/lib/lookup/service";
import type { PreviewMenuCaseSelection } from "@/lib/session/types";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	parentCaseConstraint,
	previewCaseSelectionPath,
} from "../caseSelectionNavigation";
import { previewPlatformRules } from "../platform";
import { formEntryClaimChoices } from "../searchClaims";
import { workerListDocument } from "../workerModule";
import {
	androidCompanionListFrame,
	androidCompanionListFrameTexts,
} from "./androidCompanionProtocol";
import { androidListLookupResult } from "./androidListLookup";
import { verifiedAutomaticCaseCarry } from "./automaticCaseCarry";
import { loadCasesAction } from "./caseDataBinding";
import { readCaseDatabaseSnapshot } from "./caseDataBindingHelpers";
import type {
	ClaimSearchedCasesResult,
	ParentCaseSelection,
} from "./caseDataBindingTypes";
import { overlayCaseDatabasePatch } from "./caseDatabasePatch";
import { previewRegisterAction } from "./caseListRegisterAction";
import { encodeCaseReply } from "./casePropertyTransport";
import { deviceReceiptRangeSchema } from "./deviceJournal";
import { readRetainedEndpointCaseFixture } from "./endpointCaseFixture";
import {
	caseListStepSession,
	entrySessionData,
	entryWalksChoices,
} from "./entrySessionData";
import { evaluateOpeningSearchAnswers } from "./evaluateForm";
import {
	appReadsPlaces,
	appReadsWorkerGroups,
	fieldReadsCaseOutsideExpression,
} from "./expressionCaseReads";
import { FormEvaluationInputError } from "./formEvaluationTypes";
import {
	FORM_RECORDS_CHANGED,
	FORM_RECORDS_UNLOADED,
} from "./formOpeningMessages";
import {
	androidEntryPointOpeningSchema,
	type FormOpeningAudience,
	type FormOpeningProjection,
	formOpeningHoldsEntryInputs,
	formSearchFrameReferencesSchema,
	openingCaseData,
	restoreOpeningCases,
	restoreOpeningLookup,
	type SignedFormOpening,
	sealedPreviewSelectionSchema,
	signedOpeningSchema,
} from "./formOpeningSnapshot";
import { formNeedsWorkerHistory } from "./formWorkerHistory";
import { previewSessionValues } from "./identity";
import { loadLookupFixtureDataAction } from "./lookupDataBinding";
import { formLogicLookupExpressions } from "./lookupEvaluation";
import {
	caseOperationProgramLookupTableIds,
	collectConfigLookupTableIds,
} from "./lookupTableReferences";
import {
	formNeedsStartingSearchAnswers,
	holdsStartingSearchAnswers,
} from "./openingSearchAnswers";
import { resolveAuthorizedPreviewContext } from "./previewAuthorization";
import { atNavigationWidth, type PreviewDevice } from "./previewDevice";
import { previousTaskShortcutPicker, sharedMenuChoice } from "./previousTask";
import {
	SearchChoiceUnavailable,
	searchClaimFailure,
	searchClaimInputSchema,
	searchClaimSelection,
} from "./searchClaimSelection";
import { serverPreviewDataRefusalOf } from "./serverDataRefusal";
import {
	openingCarryScope,
	signFormOpening,
	signReceiptRunTransition,
	verifiesAndroidEntryPointOpening,
	verifyFormOpening,
} from "./signedFormOpening";
import {
	readSubmissionSearchFrames,
	SearchFrameUnavailableError,
} from "./submissionSearchFrames";
import {
	readDeviceJournalPatches,
	submittedDeviceCaseRead,
} from "./submittedDeviceCaseRead";
import {
	evaluateFormOpeningActions,
	InvalidWebActivityWindowError,
	recordWebActivityOpening,
} from "./webFormActivityOpening";
import { workerLocationFixture, workerPlaceIds } from "./workerLocationFixture";
import { formOpeningSearches, formSearchReads } from "./xpathInstances";

/** The browser's zone as the server evaluates it. An id the server cannot
 * read stops the opening, before the worker answers anything. */
function openingDeviceTimeZone(reported: string | undefined): string {
	const zone = resolveDeviceTimeZone(reported);
	if (zone === undefined)
		throw new FormEvaluationInputError(
			unknownDeviceTimeZoneMessage(reported ?? ""),
		);
	return zone;
}

const lookupChoiceSchema = z.strictObject({
	command: calloutCommandSchema.optional(),
	moduleUuid: uuidSchema,
	receipt: uuidSchema,
});

const manualChoiceSchema = z.strictObject({
	selection: uuidSchema,
	caseId: z.string().min(1),
	androidLookup: lookupChoiceSchema.optional(),
});

const requestSchema = z.strictObject({
	app: z.string().min(1),
	module: uuidSchema,
	form: uuidSchema,
	run: z.uuid(),
	entry: z.uuid(),
	blueprintDigest: z.string().regex(/^[0-9a-f]{64}$/),
	persona: uuidSchema.optional(),
	viewerTimeZone: z.string().max(128).optional(),
	navigationWidth: z.number().int().min(1).max(100_000).optional(),
	bound: z.array(z.string().min(1)).optional(),
	recordSelection: sealedPreviewSelectionSchema.optional(),
	firstMenuSupplier: uuidSchema.optional(),
	registrationHost: uuidSchema.optional(),
	boundedFlatClose: z.literal(true).optional(),
	parentChoices: z.record(uuidSchema, z.array(z.string().min(1))).optional(),
	androidLookup: z.array(lookupChoiceSchema).optional(),
	calculationSearches: formSearchFrameReferencesSchema.optional(),
	caseListSearchText: z.string().optional(),
	entrySupplies: creationLaunchSchema.optional(),
	previous: signedOpeningSchema.optional(),
	restore: z.literal(true).optional(),
	resumeInto: z.uuid().optional(),
	choice: manualChoiceSchema
		.extend({
			search: searchClaimInputSchema
				.extend({ caseType: z.string().min(1) })
				.optional(),
		})
		.optional(),
	carried: z.array(manualChoiceSchema).optional(),
	androidEntryPoint: androidEntryPointOpeningSchema.optional(),
	/** The form entries the device submitted since it last synced, in the
	 * order of their receipts: it holds each one's committed patch. */
	receiptRange: deviceReceiptRangeSchema.optional(),
});

// Only a manual choice on an already signed opening can post this claim.
const claimRequestSchema = requestSchema
	.pick({
		app: true,
		module: true,
		form: true,
		run: true,
		entry: true,
		blueprintDigest: true,
		persona: true,
		viewerTimeZone: true,
		navigationWidth: true,
		previous: true,
		choice: true,
	})
	.required({ previous: true, choice: true });

function validSelectionIds(ids: readonly string[], maximum: number): boolean {
	return ids.length <= maximum && new Set(ids).size === ids.length;
}

function tablesForOpening(doc: BlueprintDoc, form: Uuid) {
	const contentUuid = formContentUuid(doc, form);
	const content = doc.forms[contentUuid];
	const menuId = moduleUuidOfForm(doc, form);
	const selections = formCaseSelections(doc, form);
	// The questions and writes run from the source form. Keep entry
	// expressions scoped to the active route since shared choices reuse IDs.
	const carriers = [
		form,
		...(formStructure(doc, contentUuid)?.fields.keys() ?? []),
		...(content.caseOperations ?? []).map((op) => op.uuid),
	];
	// A standalone Search can read tables in its starting or hidden
	// values, including when Web Apps reopens a Basic list.
	for (const { source } of selections) {
		if (source.kind !== "choose") continue;
		const menu = menuWithInheritedCaseSettings(doc, source.module);
		const search = menu && effectiveCaseSearchConfig(menu);
		if (search && !search.formsReadSearch && !search.projectSearch)
			carriers.push(source.module);
	}
	const tables = new Set([
		...caseOperationProgramLookupTableIds(doc, carriers),
		...collectConfigLookupTableIds(
			undefined,
			formLogicLookupExpressions(doc, form),
		),
	]);
	/* A Search's starting and hidden answers, which the form reads or which
	 * the opening works out for a rerun from them, may read lookups. */
	for (const supplier of menuId
		? formSearchReads(doc, form, menuId).keys()
		: []) {
		const menu = menuWithInheritedCaseSettings(doc, supplier);
		if (menu && moduleFormsReadSearch(menu))
			for (const table of caseOperationProgramLookupTableIds(doc, [supplier]))
				tables.add(table);
	}
	for (const { source } of selections) {
		if (source.kind === "table") tables.add(source.table);
		if (source.kind === "choose")
			for (const id of collectConfigLookupTableIds(
				doc.modules[source.module]?.caseListConfig,
			))
				tables.add(id);
	}
	return [...tables];
}

export async function readFormOpeningAction(
	input: Omit<z.input<typeof requestSchema>, "resumeInto">,
	device: PreviewDevice,
) {
	const result = await readOpening(input, device);
	if (result.kind === "receipt-run-ready" || result.kind === "claim-result")
		return {
			kind: "reopen",
			message: FORM_RECORDS_UNLOADED,
		} as const;
	return result.kind === "opening" ? encodeCaseReply(result) : result;
}

/** Claim the result on the signed step before rewinding it into the form.
 * Web Apps can still refuse it on the original list after the claim lands. */
export async function claimFormSearchResultAction(
	input: z.input<typeof claimRequestSchema>,
	device: PreviewDevice,
): Promise<ClaimSearchedCasesResult> {
	const result = await readOpening(input, device, "claim");
	if (result.kind === "claim-result") return result.claim;
	if (result.kind === "unauthenticated") return result;
	return {
		kind: "refused",
		message:
			("message" in result ? result.message : undefined) ??
			new SearchChoiceUnavailable().message,
	};
}

export async function authorizeSavedFormReceiptRun(
	input: z.input<typeof requestSchema> & { resumeInto: string; restore: true },
	device: PreviewDevice,
) {
	// The return value deliberately carries no opening snapshot.
	const result = await readOpening(input, device);
	return result.kind === "receipt-run-ready" ? result.transition : undefined;
}

async function readOpening(
	input: z.input<typeof requestSchema>,
	device: PreviewDevice,
	operation: "open" | "claim" = "open",
) {
	const parsed = (
		operation === "claim" ? claimRequestSchema : requestSchema
	).safeParse(input);
	const reopen = {
		kind: "reopen",
		message: FORM_RECORDS_CHANGED,
	} as const;
	/* The record the form opens on is no longer one the worker's device
	 * holds: the worker can choose another on its list. */
	const unavailable = { kind: "record-unavailable" } as const;
	/* Web Apps tests the chosen case against its list's filter again and the
	 * case no longer passes: Web Apps shows "Could not select case".
	 * `filterDraws` says whether the filter draws anew on each check, the
	 * one cause that refuses a case the list just showed. `refused` says
	 * which choice it was, on the list of `menu`: a parent chosen on an
	 * earlier list, the case the form opens on, or a case chosen on one of
	 * the form's own steps, so the worker is sent back to that list.
	 * `laterLists` names the lists chosen after it on the way to the form:
	 * for a refused parent, ending with the menu that asks for the form, so
	 * the worker chooses on that list again as that menu asked for it (on a
	 * menu listing another menu's forms, the listing menu's parent screen
	 * over its source's parent cases, `listedForms.ts::basicMenuSelectionPath`);
	 * none for the form's own lists. */
	const notSelectable = (
		{ filterDraws }: { readonly filterDraws: boolean },
		refused: "parent" | "own" | "form-step",
		menu: Uuid,
		laterLists: readonly Uuid[] = [],
	) =>
		({
			kind: "record-not-selectable",
			filterDraws,
			refused,
			menu,
			laterLists,
		}) as const;
	if (!parsed.success || (operation === "claim" && !parsed.data.choice?.search))
		return reopen;
	const args: z.output<typeof requestSchema> = parsed.data;
	try {
		const context = await resolveAuthorizedPreviewContext({
			workerSession: true,
			appId: args.app,
			personaUuid: args.persona,
			required: "view",
			device,
			loadBlueprint: true,
		});
		if (context.kind !== "ready") return context;
		const platformRules = previewPlatformRules(context.device.platform);
		if (
			!context.sessionId ||
			!context.blueprint ||
			context.baseSeq === undefined
		)
			return reopen;
		const doc = context.blueprint;
		if (
			!routeContainsForm(doc, args.module, args.form) ||
			canonicalJsonDigest(toPersistableDoc(doc)) !== args.blueprintDigest
		)
			return reopen;
		if (args.registrationHost) {
			const launch = previewRegisterAction(
				doc,
				args.registrationHost,
				context.device.platform,
			);
			const destination = caseListRegistrationReturnOf(
				doc,
				args.registrationHost,
			);
			if (
				args.previous ||
				args.androidEntryPoint ||
				args.entrySupplies ||
				platformRules.automaticChoiceRewind !== "keep-result" ||
				launch?.arm !== "always" ||
				launch.formUuid !== args.form ||
				launch.formModuleUuid !== args.module ||
				!destination ||
				destination.kind === "own"
			)
				return reopen;
		}
		const audience: FormOpeningAudience = {
			app: args.app,
			project: context.scope.projectId,
			actor: context.identity.actorUserId,
			session: context.sessionId,
			worker: context.identity.ownerId,
			persona: context.identity.personaUuid ?? null,
			device: context.device,
			run: args.run,
			module: args.module,
			form: args.form,
			entry: args.entry,
			revision: context.baseSeq,
			blueprintDigest: args.blueprintDigest,
		};
		const secret = process.env.BETTER_AUTH_SECRET ?? "";
		const previous =
			args.previous &&
			(await verifyFormOpening(secret, audience, args.previous));
		if (
			args.androidEntryPoint &&
			(previous ||
				args.choice ||
				!args.carried?.length ||
				!verifiesAndroidEntryPointOpening(
					secret,
					audience,
					args.androidEntryPoint,
					args.carried,
				))
		)
			return reopen;
		const receiptRange = previous?.submittedReceiptRange ?? args.receiptRange;
		const journal = receiptRange
			? { run: args.run, ...receiptRange }
			: undefined;
		if (
			previous &&
			(args.calculationSearches !== undefined ||
				args.caseListSearchText !== undefined ||
				args.entrySupplies !== undefined)
		)
			return reopen;
		const entrySupplies = previous?.entrySupplies ?? args.entrySupplies;
		const caseListSearchText =
			previous?.caseListSearchText ?? args.caseListSearchText;
		if (entrySupplies) {
			const target = entryPointByUuid(
				doc,
				entrySupplies.entryPointUuid,
			)?.target;
			if (target?.kind !== "form" || target.formUuid !== args.form)
				return reopen;
			const requirements = entryPointRequirements(doc, target);
			if (
				!requirements.available ||
				suppliedCreationIssue(
					requirements.requiredCreations,
					entrySupplies.creations,
				)
			)
				return reopen;
		}
		const groupFixture = appReadsWorkerGroups(doc)
			? { workerGroups: context.restoreScope.groups }
			: undefined;
		const profile = authoredBoundedFlatSelection(doc, args.module, args.form);
		let sealedRecords:
			| readonly { caseId: string; caseType: string }[]
			| undefined;
		let sealedParents: ParentCaseSelection | null = null;
		const linkedCaseTypes = new Map<string, string>();
		let endpointSearches: FormOpeningProjection["endpointSearches"];
		let endpointSelectionAudience: PreviewSelectionAudience | undefined;
		const destination = menuWithInheritedCaseSettings(doc, args.module);
		const selectionSource =
			args.recordSelection?.sourceModule ??
			args.firstMenuSupplier ??
			args.module;
		if (args.recordSelection) {
			if (!destination) return reopen;
			const linked = args.recordSelection.linkedFrom;
			const linkedForm = linked && doc.forms[linked.form];
			const linkedOwner = linked && moduleUuidOfForm(doc, linked.form);
			const linkedModule = linked?.module ?? linkedOwner;
			const followsLink =
				linked &&
				linkedForm &&
				linkedModule &&
				routeContainsForm(doc, linkedModule, linked.form) &&
				CASE_LOADING_FORM_TYPES.has(linkedForm.type) &&
				CASE_LOADING_FORM_TYPES.has(doc.forms[args.form].type) &&
				caseSelectionCanFlowBetweenModules(
					menuWithInheritedCaseSettings(doc, linkedModule) ??
						doc.modules[linkedModule],
					destination,
				) &&
				formLinkEntries(linkedForm).some(({ link }) => {
					if (link.datums !== undefined) return false;
					const target = resolveFormLinkTarget(
						doc,
						linked.form,
						link.target,
						linkedModule,
					);
					return (
						target?.type === "form" &&
						target.moduleUuid === args.module &&
						target.formUuid === args.form
					);
				});
			const endpointUuid = args.recordSelection.endpoint;
			const endpoint =
				endpointUuid &&
				entryPointInventory(doc).find(
					(item) => item.entryPoint.uuid === endpointUuid,
				);
			const endpointRequirements =
				endpoint && entryPointRequirements(doc, endpoint.target);
			const fixtureRequired =
				endpointRequirements?.available &&
				endpointRequirements.caseFixtures.length > 0;
			const endpointProvidesSelection =
				endpointRequirements?.available &&
				endpointRequirements.requiredSelections.some(
					(requirement) =>
						(requirement.cardinality === "multiple" || fixtureRequired) &&
						requirement.moduleUuid === selectionSource &&
						(linked ||
							(endpoint &&
								endpoint.target.moduleUuid === args.module &&
								(endpoint.target.kind !== "form" ||
									endpoint.target.formUuid === args.form)) ||
							requirement.destinationConsumers?.includes(args.module) ||
							requirement.firstMenuConsumers?.includes(args.module)),
				);
			const source = menuWithInheritedCaseSettings(doc, selectionSource);
			const selection = source?.caseListConfig?.selection;
			const shared =
				args.firstMenuSupplier === selectionSource &&
				firstMenuSuppliesForm(
					doc,
					args.module,
					args.form,
					selectionSource,
					platformRules.poppedEntrySelections === "session",
				);
			const inherits =
				destination.parentModuleUuid === selectionSource &&
				source &&
				!source.parentCaseModuleUuid &&
				!destination.parentCaseModuleUuid &&
				caseSelectionCanFlowBetweenModules(source, destination);
			if (
				(!selection && !fixtureRequired) ||
				(fixtureRequired !== true &&
					args.recordSelection.fixtureDigest !== undefined) ||
				(endpointUuid !== undefined && !endpointProvidesSelection) ||
				(linked
					? !followsLink
					: selectionSource !== args.module && !shared && !inherits) ||
				(args.firstMenuSupplier !== undefined && !shared) ||
				!platformRules.severalCaseSelection ||
				args.previous ||
				args.bound ||
				args.choice ||
				args.boundedFlatClose ||
				args.restore ||
				args.resumeInto ||
				doc.forms[args.form]?.caseSelections !== undefined
			)
				return reopen;
			const db = await getCaseStoreDatabase();
			const { id, revision } = args.recordSelection;
			const linkedCarryScope =
				linked &&
				openingCarryScope({
					...audience,
					journalGeneration: receiptRange?.generation,
				});
			const selectionAudience: PreviewSelectionAudience = {
				app: audience.app,
				project: audience.project,
				actor: audience.actor,
				session: audience.session,
				worker: audience.worker,
				run: uuidSchema.parse(args.run),
				module: selectionSource,
				endpoint: endpointUuid,
				blueprintDigest: args.blueprintDigest,
			};
			const sealed = await db.transaction().execute((tx) =>
				readSealedPreviewSelection(
					tx,
					selectionAudience,
					id,
					revision,
					endpointUuid
						? CASE_SELECTION_MAXIMUM
						: Math.min(
								selection?.maximum ?? 1,
								caseSelectionMaximum(destination),
							),
					linked &&
						linkedModule &&
						linkedOwner &&
						linkedCarryScope !== undefined
						? {
								...linked,
								module: linkedModule,
								legacyModule: linkedOwner,
								openingCarryScope: linkedCarryScope,
							}
						: undefined,
				),
			);
			sealedRecords = sealed?.records;
			sealedParents = sealed?.parents ?? null;
			if (!sealedRecords?.length) return unavailable;
			if (fixtureRequired) {
				endpointSearches = await readRetainedEndpointCaseFixture(
					selectionAudience,
					args.recordSelection,
				);
				if (!endpointSearches) return unavailable;
				if (!linked) endpointSelectionAudience = selectionAudience;
			}
			if (linked && linkedCarryScope !== undefined) {
				// The selected identities stay in their original order. Only the
				// form that passed them can establish a new type for this entry.
				const patch = await context.store.readSubmittedCaseDatabasePatch({
					appId: args.app,
					entryKey: linked.entry,
					openingCarryScope: linkedCarryScope,
				});
				if (!patch) return unavailable;
				if (patch.unchangedCaseIds !== "all") {
					const unchanged = new Set(patch.unchangedCaseIds);
					for (const row of patch.rows) {
						if (!unchanged.has(row.case_id))
							linkedCaseTypes.set(row.case_id, row.case_type);
					}
				}
			}
		}

		if (
			args.firstMenuSupplier &&
			(args.previous ||
				(!args.bound?.length && !sealedRecords) ||
				args.boundedFlatClose ||
				(profile && !sealedRecords) ||
				doc.forms[args.form]?.caseSelections !== undefined)
		)
			return reopen;
		const needsFullSelectedRestore = (
			args.bound ??
			previous?.primaryCaseIds ??
			[]
		).some((id) => id.includes(" "));
		if (
			!needsFullSelectedRestore &&
			!args.recordSelection &&
			!previous?.recordSelection &&
			(profile || args.boundedFlatClose || previous?.boundedFlatClose)
		) {
			if (
				!profile ||
				!platformRules.severalCaseSelection ||
				args.choice ||
				args.carried?.length ||
				Object.keys(args.parentChoices ?? {}).length ||
				(previous &&
					(!previous.boundedFlatClose ||
						!args.restore ||
						args.bound ||
						args.receiptRange)) ||
				(!previous && (args.restore || args.resumeInto))
			)
				return reopen;
			if (previous?.boundedFlatClose && args.resumeInto) {
				if (!previous.complete || !platformRules.resumeDraftAcrossRuns)
					return reopen;
				return {
					kind: "receipt-run-ready",
					transition: signReceiptRunTransition(secret, audience, {
						from: args.run,
						to: args.resumeInto,
						entry: args.entry,
					}),
				} as const;
			}
			const caseIds = previous?.primaryCaseIds ?? args.bound ?? [];
			const expiresAt =
				previous?.boundedFlatClose?.expiresAt ??
				Date.now() + 24 * 60 * 60 * 1000;
			if (
				!caseIds.length ||
				!validSelectionIds(caseIds, profile.previewMaximum) ||
				expiresAt <= Date.now()
			)
				return unavailable;
			const deviceCasePatch = await submittedDeviceCaseRead(
				args.app,
				context,
				journal,
			);
			const cases = await context.store.readFlatCloseSelection({
				appId: args.app,
				caseIds,
				caseType: profile.caseType,
				restoreScope: context.restoreScope,
				deviceCasePatch,
				...(!previous &&
					profile.selection.autoSelect && {
						automaticMaximum: profile.previewMaximum,
					}),
			});
			if (!cases) return unavailable;
			const submittedCaseIds = cases.rows.flatMap((row) =>
				row.deviceReceivedCaseId !== undefined &&
				(row.case_id !== row.deviceReceivedCaseId || row.deviceLocalOpenedOn)
					? [row.case_id]
					: [],
			);
			const projection: FormOpeningProjection = previous ?? {
				startedAt: new Date().toISOString(),
				cases: openingCaseData({ ...cases, ...groupFixture }),
				...(receiptRange && { submittedReceiptRange: receiptRange }),
				...(submittedCaseIds.length > 0 && { submittedCaseIds }),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: caseIds,
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: true,
				caseListSearchText,
				entrySupplies,
				...(formNeedsWorkerHistory(doc, args.form) && {
					workerIdentity: context.identity,
				}),
				boundedFlatClose: { expiresAt },
			};
			return {
				kind: "opening",
				projection,
				evidence:
					args.previous ??
					(await signFormOpening(secret, audience, projection)),
				next: undefined,
				activityNotice: undefined,
			} as const;
		}
		let prior: FormOpeningProjection;
		/* The cases the submission that opened this entry left on the device,
		 * which its list no longer need show (a case it closed). */
		let submittedCaseIds = new Set<string>();
		if (previous) {
			prior = previous;
			if (
				args.bound ||
				args.parentChoices ||
				args.carried ||
				args.receiptRange ||
				(args.restore ? args.choice : prior.complete || !args.choice)
			)
				return reopen;
			if (args.resumeInto) {
				if (
					!args.restore ||
					!prior.complete ||
					!platformRules.resumeDraftAcrossRuns
				)
					return reopen;
				return {
					kind: "receipt-run-ready",
					transition: signReceiptRunTransition(secret, audience, {
						from: args.run,
						to: args.resumeInto,
						entry: args.entry,
					}),
				} as const;
			}
			submittedCaseIds = new Set(prior.submittedCaseIds ?? []);
			if (
				!(await context.store.holdsDeviceCases({
					appId: args.app,
					restoreScope: context.restoreScope,
					caseIds: prior.cases.rows
						.map((row) => row.case_id)
						.filter((id) => !submittedCaseIds.has(id)),
				}))
			)
				return prior.primaryCaseIds.length ? unavailable : reopen;
			if (appReadsWorkerGroups(doc)) {
				const held = prior.cases.workerGroups;
				const current = new Set(
					context.restoreScope.groups.map((group) => group.id),
				);
				if (!held || held.some((group) => !current.has(group.id)))
					return reopen;
			}
			if (prior.cases.locations?.length) {
				const currentPlaces = new Set(
					await workerPlaceIds(args.app, context.blueprint, args.persona),
				);
				if (prior.cases.locations.some((place) => !currentPlaces.has(place.id)))
					return reopen;
			}
			if (prior.lookup.definitions.length) {
				const currentTables = await getLookupDefinitions(
					context.scope,
					prior.lookup.definitions.map((table) => table.id),
				);
				const present = new Set(
					currentTables.definitions.map((table) => table.id),
				);
				if (prior.lookup.definitions.some((table) => !present.has(table.id)))
					return reopen;
			}
		} else {
			if (args.choice || args.restore || args.resumeInto) return reopen;
			// Reject an oversized or duplicate selection before reading tables or
			// building the worker's full device snapshot. The ordinary availability
			// checks below still prove scope, list membership, and linked parents.
			const owner = doc.forms[args.form];
			const isCaseForm = owner.type === "followup" || owner.type === "close";
			if (
				owner.caseSelections === undefined &&
				isCaseForm &&
				args.bound &&
				!validSelectionIds(
					args.bound,
					caseSelectionMaximum(
						menuWithInheritedCaseSettings(doc, args.module) ??
							doc.modules[args.module],
					),
				)
			)
				return unavailable;
			for (const [menu, ids] of Object.entries(args.parentChoices ?? {})) {
				if (
					!doc.modules[menu] ||
					!validSelectionIds(ids, CASE_SELECTION_MAXIMUM)
				)
					return reopen;
			}
			const tableIds = tablesForOpening(doc, args.form);
			const lookup = await loadLookupFixtureDataAction(
				args.app,
				tableIds,
				context.identity.personaUuid,
			);
			if (lookup.kind !== "data") return lookup;
			if (
				tableIds.some(
					(id) => !lookup.data.definitions.some((table) => table.id === id),
				)
			)
				return reopen;
			const webActivityRestoreStartedAt =
				platformRules.recentFormActivity &&
				doc.forms[formContentUuid(doc, args.form)]?.activityKeyText
					? Date.now()
					: undefined;
			const content = formContentUuid(doc, args.form);
			const landing = effectivePostSubmit(doc, args.form);
			const historyOnly =
				formNeedsWorkerHistory(doc, args.form) &&
				!CASE_LOADING_FORM_TYPES.has(doc.forms[args.form].type) &&
				!formOpeningHoldsEntryInputs(doc, args.form) &&
				![...(formStructure(doc, content)?.fields.keys() ?? [])].some((uuid) =>
					fieldReadsCaseOutsideExpression(doc.fields[uuid], doc),
				) &&
				doc.forms[content].formLinks === undefined &&
				landing !== "previous" &&
				landing !== "parentMenu" &&
				landing !== "module" &&
				!args.bound?.length &&
				!args.carried?.length &&
				Object.keys(args.parentChoices ?? {}).length === 0 &&
				!args.recordSelection &&
				!receiptRange &&
				!args.androidEntryPoint &&
				formSearchReads(doc, args.form, args.module).size === 0;
			const readRestore = () =>
				readCaseDatabaseSnapshot(context.store, {
					appId: args.app,
					restoreScope: context.restoreScope,
				});
			let restore = historyOnly
				? { rows: [], indices: [] }
				: await readRestore();
			if (
				endpointSelectionAudience?.endpoint &&
				sealedRecords &&
				args.recordSelection
			) {
				const held = new Set(restore.rows.map((row) => row.case_id));
				const parentSelections: Record<string, PreviewMenuCaseSelection> = {};
				for (const [module, ids] of Object.entries(args.parentChoices ?? {})) {
					const caseType = menuWithInheritedCaseSettings(
						doc,
						module as Uuid,
					)?.caseType;
					if (!caseType || ids.some((id) => !held.has(id))) return unavailable;
					parentSelections[module] = {
						caseType,
						cases: ids.map((caseId) => ({ caseId })),
					};
				}
				const claimChoices = formEntryClaimChoices({
					doc,
					moduleUuid: args.module,
					formUuid: args.form,
					chosen: sealedRecords.map(({ caseId }) => ({ caseId })),
					selections: parentSelections,
				});
				if (claimChoices.some(({ caseId }) => !held.has(caseId))) {
					try {
						await context.store.claimCases({
							appId: args.app,
							caseIds: [],
							endpointArguments: [
								{
									audience: {
										...endpointSelectionAudience,
										endpoint: endpointSelectionAudience.endpoint,
									},
									id: args.recordSelection.id,
									revision: args.recordSelection.revision,
								},
							],
							entryPointRestoreScope: context.restoreScope,
							expectedAppMutationSeq: audience.revision,
						});
					} catch (error) {
						if (
							error instanceof AppAccessError &&
							error.reason === "insufficient_role"
						)
							return {
								kind: "error",
								message:
									"This form claims a case for the Preview worker. You can open it with Project edit access.",
							} as const;
						throw error;
					}
					restore = await readRestore();
				}
			}
			/* A device keeps what it submitted until it syncs, a case a
			 * submission closed among it, so the form reads the restore with
			 * each of those submissions' committed patches, read from this
			 * actor's own receipts, laid over it in order. */
			let restored = restore;
			let visibleCaseIds: ReadonlySet<string> | undefined;
			const patches = journal
				? await readDeviceJournalPatches(args.app, context, journal)
				: [];
			if (!patches) return reopen;
			for (const submitted of patches) {
				const unchanged = new Set(
					submitted.unchangedCaseIds === "all"
						? submitted.rows.map((row) => row.case_id)
						: submitted.unchangedCaseIds,
				);
				let patch = submitted;
				if (unchanged.size > 0) {
					const visible =
						visibleCaseIds ?? new Set(restore.rows.map((row) => row.case_id));
					visibleCaseIds = visible;
					const excluded = new Set(
						[...unchanged].filter((caseId) => !visible.has(caseId)),
					);
					patch = {
						...submitted,
						rows: submitted.rows.filter((row) => !excluded.has(row.case_id)),
						indices: submitted.indices.filter(
							(edge) => !excluded.has(edge.case_id),
						),
					};
				}
				restored = overlayCaseDatabasePatch(restored, patch);
				for (const row of patch.rows)
					if (!unchanged.has(row.case_id)) submittedCaseIds.add(row.case_id);
			}
			const blankEndpointIds = new Set(args.androidEntryPoint?.blankCaseIds);
			if (blankEndpointIds.size > 0) {
				restored = {
					...restored,
					rows: restored.rows.filter(
						(row) => !blankEndpointIds.has(row.case_id),
					),
					indices: restored.indices.filter(
						(edge) => !blankEndpointIds.has(edge.case_id),
					),
				};
				for (const caseId of blankEndpointIds) submittedCaseIds.delete(caseId);
			}
			const cases = appReadsPlaces(doc)
				? {
						...restored,
						locations: await workerLocationFixture(
							args.app,
							context.blueprint,
							args.persona,
						),
					}
				: restored;
			const linkedWrites = doc.forms[
				formContentUuid(doc, args.form)
			]?.caseOperations?.some((operation) =>
				operation.writes?.some((write) => write.fromLinkedRecord),
			);
			const aliasLinks = linkedWrites
				? await readAliasLinkWitnesses(context.store, args.app, cases)
				: undefined;
			prior = {
				...(webActivityRestoreStartedAt !== undefined && {
					webActivityRestoreStartedAt,
				}),
				cases: openingCaseData({ ...cases, ...groupFixture }),
				...(aliasLinks && { aliasLinks }),
				...(receiptRange && { submittedReceiptRange: receiptRange }),
				lookup: lookup.data,
				...(endpointSearches && { endpointSearches }),
				choices: [],
				primaryCaseIds: [],
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: false,
			};
		}
		let snapshot = restoreOpeningCases(prior.cases);
		const rows = new Map(snapshot.rows.map((row) => [row.case_id, row]));
		function restoredTypeOf(id: string): string | undefined {
			const row = rows.get(id);
			return row && normalizeCaseScalarTextValue(row.case_type);
		}
		const lookupData = restoreOpeningLookup(prior.lookup);
		const session = previewSessionValues(
			previous?.workerIdentity ?? context.identity,
			context.device,
		);
		const menuSelections: Record<string, PreviewMenuCaseSelection> = {};
		type CaseCarry = "submitted" | "linked" | undefined;
		async function available(
			module: Uuid,
			ids: readonly string[],
			parentCase: ParentCaseSelection | undefined,
			explicit: boolean,
			chosenCaseIds: Readonly<Record<string, string>> | undefined,
			carry: CaseCarry,
			selectionSourceUuid: Uuid | undefined,
			listFilter: "left-out" | "as-chosen",
		) {
			if (ids.length === 0) return true;
			const listedWithFilter = workerListDocument(
				doc,
				module,
				explicit ? "form-selection" : undefined,
				true,
				selectionSourceUuid,
			);
			const listed =
				listFilter === "as-chosen" &&
				chosenCaseFilter(listedWithFilter, module) === "live"
					? listedWithFilter
					: withoutListFilter(listedWithFilter, module);
			const list = listed.modules[module];
			if (
				!list?.caseType ||
				!validSelectionIds(ids, explicit ? 1 : caseSelectionMaximum(list)) ||
				ids.some((id) => {
					const type = restoredTypeOf(id);
					return (
						type === undefined ||
						(explicit
							? type !== list.caseType
							: !menuOffersRecordType(list, type))
					);
				})
			)
				return false;
			// A verified Android link keeps the exact chain after closure.
			// Each step still needs the right type and its direct parent.
			// Older receipt ranges retain only unfiltered submitted rows.
			const carried =
				carry === "linked"
					? ids
					: carry === "submitted" &&
							!receiptRange?.generation &&
							listedWithFilter.modules[module]?.caseListConfig?.filter ===
								undefined
						? ids.filter((id) => submittedCaseIds.has(id))
						: [];
			if (
				carried.length &&
				parentCase &&
				(parentCase.caseIds.some((id) => {
					const type = restoredTypeOf(id);
					return (
						type === undefined ||
						(type !== parentCase.caseType &&
							!parentCase.additionalCaseTypes?.includes(type))
					);
				}) ||
					carried.some(
						(id) =>
							!snapshot.indices.some(
								(edge) =>
									edge.case_id === id &&
									edge.depth === 1 &&
									parentCase.caseIds.includes(edge.ancestor_id) &&
									(parentCase.index === undefined
										? edge.relationship !== "extension"
										: edge.identifier === parentCase.index),
							),
					))
			)
				return false;
			const toChoose = ids.filter((id) => !carried.includes(id));
			if (toChoose.length === 0) return true;
			const result = await loadCasesAction({
				appId: args.app,
				caseType: list.caseType,
				moduleUuid: module,
				viewerTimeZone: args.viewerTimeZone,
				caseIds: toChoose,
				...(journal && { deviceJournal: journal }),
				blueprint: listed,
				caseListConfig: list.caseListConfig,
				excludedOwnerIdsExpression: list.caseSearchConfig?.excludedOwnerIds,
				chosenCaseIds:
					chosenCaseIds ??
					caseListStepSession(doc, module, {
						menuSelections,
						caseDatabase: snapshot,
						session,
					}).chosenCaseIds,
				device,
				personaUuid: args.persona,
				parentCase,
			});
			return result.kind === "rows" && result.rows.length === toChoose.length;
		}
		/** How a check of a case the worker chose on a list reads the list's
		 *  filter: Web Apps tests the chosen case again, drawing anew; Android
		 *  keeps the case its list showed, which a filter drawing `random()`
		 *  or `uuid()` may not keep on a second draw
		 *  (`platform.ts::PreviewPlatformRules.chosenCaseFilter`). */
		function chosenCaseFilter(
			listed: BlueprintDoc,
			menu: Uuid,
		): "live" | "left-out" {
			return platformRules.chosenCaseFilter === "kept-as-listed" &&
				filterDraws(listed.modules[menu]?.caseListConfig)
				? "left-out"
				: "live";
		}
		/** A case the worker chose on `module`'s list, checked as the platform
		 *  checks it: `true` where it is kept; Web Apps' "Could not select
		 *  case" where only the list's filter refuses it now, saying whether
		 *  the filter draws; `false` where the case is gone from the list
		 *  whatever the filter says. Every choice of the entry is checked so:
		 *  a parent chosen before it, the menu's own selection and the
		 *  form's own choices alike. */
		async function chosenAvailable(
			module: Uuid,
			ids: readonly string[],
			parentCase?: ParentCaseSelection,
			explicit = false,
			chosenCaseIds?: Readonly<Record<string, string>>,
			carry?: CaseCarry,
			selectionSourceUuid?: Uuid,
		): Promise<true | false | { readonly filterDraws: boolean }> {
			const check = (listFilter: "left-out" | "as-chosen") =>
				available(
					module,
					ids,
					parentCase,
					explicit,
					chosenCaseIds,
					carry,
					selectionSourceUuid,
					listFilter,
				);
			if (await check("as-chosen")) return true;
			if (
				platformRules.chosenCaseFilter !== "tests-again" ||
				!(await check("left-out"))
			)
				return false;
			const listed = workerListDocument(
				doc,
				module,
				explicit ? "form-selection" : undefined,
				true,
				selectionSourceUuid,
			);
			return {
				filterDraws: filterDraws(listed.modules[module]?.caseListConfig),
			};
		}
		const owner = doc.forms[args.form];
		let bound =
			sealedRecords?.map(({ caseId }) => caseId) ??
			args.bound ??
			prior.primaryCaseIds;
		const parentChoices: Readonly<Record<string, readonly string[]>> =
			args.parentChoices ?? prior.parentChoices ?? {};
		const implicit = entrySelectionSettings(owner) === undefined;
		const advancedEntry = menuEntriesAreAdvanced(doc, args.module);
		// A bound case came from the shortcut's own browse list. Only
		// a walk of its original picker checks the owning menu's list.
		const picker = previousTaskShortcutPicker(doc, args.module, args.form);
		const walkedPicker =
			picker &&
			!bound.length &&
			args.carried?.length === 1 &&
			args.carried[0].selection === picker.selectionUuid
				? picker
				: undefined;
		const selectingMenu =
			args.recordSelection?.sourceModule ??
			prior.recordSelection?.sourceModule ??
			args.firstMenuSupplier ??
			prior.firstMenuSupplier ??
			walkedPicker?.moduleUuid ??
			args.module;
		const chain = previewCaseSelectionPath(doc, selectingMenu).slice(0, -1);
		const keepsResult = platformRules.automaticChoiceRewind === "keep-result";
		// An inline query still checks its bound ID, but never offers a
		// local picker just because the form needs a signed opening.
		const inline = moduleOwnFormsReadSearch(doc.modules[args.module]);
		const automatic =
			receiptRange &&
			!args.androidEntryPoint &&
			!prior.androidEndpointBlankCases &&
			!entrySupplies &&
			!sealedRecords &&
			(!args.firstMenuSupplier || (implicit && keepsResult)) &&
			!args.androidLookup?.length &&
			(implicit
				? !previous &&
					(keepsResult || (!chain.length && !inline)) &&
					((!args.carried?.length && bound.length === 1) ||
						(!keepsResult && walkedPicker))
				: (args.carried ?? prior.carried)?.length && !args.bound?.length)
				? await verifiedAutomaticCaseCarry(
						doc,
						audience,
						receiptRange,
						keepsResult
							? {
									session,
									caseDatabase: snapshot,
									lookupData,
									firstMenuSupplier: args.firstMenuSupplier,
								}
							: undefined,
						!previous &&
							!args.bound &&
							!Object.keys(parentChoices).length &&
							!args.carried?.some((choice) => choice.androidLookup)
							? args.carried
							: undefined,
					)
				: undefined;
		// A child can belong to several households. Keep the linked route
		// only when every choice matches the same submitted frame.
		const matchedBound =
			automatic?.bound !== undefined &&
			automatic.bound === bound[0] &&
			rows.has(bound[0]) &&
			chain.every(({ detail }) => {
				const ids = parentChoices[detail];
				return ids?.length === 1 && automatic.parents?.get(detail) === ids[0];
			});
		const keepBound = matchedBound && keepsResult;
		for (const [index, { detail: menu, source }] of chain.entries()) {
			const ids = parentChoices[menu];
			if (!ids?.length) continue;
			const type = menuWithInheritedCaseSettings(doc, source)?.caseType;
			const ancestor = index > 0 ? chain[index - 1].detail : undefined;
			const under = ancestor
				? parentCaseConstraint(doc, source, menuSelections[ancestor])
				: undefined;
			if (!type || (ancestor !== undefined && under === undefined))
				return reopen;
			const kept =
				args.previous !== undefined ||
				(await chosenAvailable(
					menu,
					ids,
					under,
					advancedEntry,
					undefined,
					keepBound ? "linked" : undefined,
					source,
				));
			if (kept === false) return reopen;
			if (kept !== true)
				return notSelectable(kept, "parent", menu, [
					...chain.slice(index + 1).map(({ detail }) => detail),
					selectingMenu,
				]);
			menuSelections[menu] = {
				caseType: type,
				cases: ids.map((caseId) => ({
					caseId,
					caseName: rows.get(caseId)?.case_name ?? "",
				})),
			};
		}
		if (
			Object.keys(parentChoices).some(
				(menu) => !Object.hasOwn(menuSelections, menu),
			)
		)
			return reopen;
		const own = ownFormChoice(doc, args.form);
		// A restart-only receipt names both the case and the picker, even
		// when a link supplied the picker as a bound ID. It cannot select
		// that case or skip to a later choice.
		function restartRefusedChoice(
			kept: Awaited<ReturnType<typeof chosenAvailable>>,
			automaticCarry: boolean,
			selection: Uuid | undefined,
			caseId: string,
			walks = true,
		): boolean {
			if (keepsResult || kept === true) return false;
			if (walks && (automaticCarry || (receiptRange && kept !== false)))
				return true;
			// A linked case may supply several choices. Only restart
			// the list that rejected this exact submitted ID.
			return (
				selection !== undefined &&
				automatic?.rechecks?.get(selection)?.has(caseId) === true &&
				rows.has(caseId)
			);
		}
		if (!args.previous && owner.caseSelections === undefined) {
			const isCaseForm = owner.type === "followup" || owner.type === "close";
			if (
				args.firstMenuSupplier &&
				(!isCaseForm ||
					!firstMenuSuppliesForm(
						doc,
						args.module,
						args.form,
						args.firstMenuSupplier,
						platformRules.poppedEntrySelections === "session",
					))
			)
				return unavailable;
			const parent = chain.at(-1)?.detail;
			const under = parent
				? parentCaseConstraint(doc, selectingMenu, menuSelections[parent])
				: undefined;
			// A form whose datum opens its single match automatically walks its
			// menu's choices here instead; each one is checked as it is reached.
			// A rejected common choice on a shortcut restarts the original
			// picker with no ID. Its next answer still passes the list check.
			const walks =
				bound.length === 0 &&
				(entryWalksChoices(doc, args.form) ||
					walkedPicker ||
					(!keepsResult &&
						picker &&
						args.carried?.length === 0 &&
						sharedMenuChoice(doc, args.form, args.module)?.implicit));
			if (
				sealedRecords &&
				!args.recordSelection?.endpoint &&
				canonicalJsonDigest(sealedParents) !==
					canonicalJsonDigest(under ?? null)
			)
				return unavailable;
			if (
				(!walks && isCaseForm !== bound.length > 0) ||
				(isCaseForm && parent && !under)
			)
				return reopen;
			if (
				sealedRecords?.some(({ caseId, caseType }) => {
					const actual = restoredTypeOf(caseId);
					const expected = linkedCaseTypes.get(caseId) ?? caseType;
					const menu = args.recordSelection?.linkedFrom
						? destination
						: menuWithInheritedCaseSettings(doc, selectingMenu);
					return (
						menu === undefined ||
						actual !== expected ||
						!menuOffersRecordType(menu, expected)
					);
				})
			)
				return unavailable;
			if (!sealedRecords) {
				// A case the list's filter alone refuses on Web Apps says so; any
				// other the list no longer holds is unavailable.
				const kept =
					(keepBound && !under) ||
					(await chosenAvailable(
						selectingMenu,
						bound,
						under,
						advancedEntry,
						undefined,
						keepBound ? "linked" : "submitted",
					));
				if (kept !== true) {
					if (
						restartRefusedChoice(
							kept,
							matchedBound,
							own?.uuid,
							bound[0],
							entryWalksChoices(doc, args.form),
						)
					)
						bound = [];
					else if (kept === false) return unavailable;
					else return notSelectable(kept, "own", selectingMenu);
				}
			}
		} else if (args.bound) return reopen;
		const lookupCounts = [...(prior.caseListLookupCounts ?? [])];
		const runId = uuidSchema.parse(args.run);
		const observeLookup = async (
			receipt: z.infer<typeof lookupChoiceSchema>,
			chosen: Readonly<Record<string, string>>,
			selectedCases?: Readonly<Record<string, readonly string[]>>,
			priorLookupCounts?: readonly number[],
		) => {
			const lookup =
				doc.modules[receipt.moduleUuid]?.caseListConfig?.deviceLookup;
			if (
				!lookup ||
				!previewPlatformRules(context.device.platform).caseListDeviceLookup
			)
				return false;
			const frame = await androidCompanionListFrame(
				...androidCompanionListFrameTexts(
					receipt.moduleUuid,
					context.identity.personaUuid,
					chosen,
					lookup,
					receipt.command,
					selectedCases,
					priorLookupCounts,
				),
			);
			const returned = await readAndroidPreviewCallout(
				{
					appId: args.app,
					projectId: audience.project,
					actorId: audience.actor,
					sessionId: audience.session,
					previewRun: runId,
					frame,
				},
				receipt.receipt,
				receipt.moduleUuid,
			);
			if (returned.kind !== "ready" || returned.result.kind !== "case-list")
				return false;
			const result = androidListLookupResult(
				{
					...returned.result,
					extras: new Map(returned.result.extras),
				},
				lookup.responses,
			);
			if (result.kind !== "matches") return false;
			lookupCounts.push(result.values.size);
			return true;
		};
		if (args.androidLookup?.length) {
			if (args.previous) return unavailable;
			const listOrder = [
				...chain
					.map(({ detail }) => detail)
					.filter((menu) => parentChoices[menu]?.length),
				// A retained command on a shortcut can ask on the owner's
				// list. Its companion ran on that list before the form opened,
				// even though the choice now travels with the entry walk.
				...(bound.length > 0 || walkedPicker ? [selectingMenu] : []),
			];
			const receipts = new Map(
				args.androidLookup.map((receipt) => [receipt.moduleUuid, receipt]),
			);
			if (
				receipts.size !== args.androidLookup.length ||
				[...receipts.keys()].some((menu) => !listOrder.includes(menu))
			)
				return unavailable;
			for (const menu of listOrder) {
				const receipt = receipts.get(menu);
				if (!receipt) continue;
				if (walkedPicker && menu === selectingMenu) {
					const command = receipt.command;
					const target = command?.kind === "search" ? command.forForm : command;
					const matches =
						target &&
						"form" in target &&
						target.module === args.module &&
						target.form === args.form;
					const fromList =
						command?.kind === "search"
							? command.module === menu && (!command.forForm || matches)
							: matches;
					if (
						menu !== walkedPicker.moduleUuid ||
						args.carried?.[0].androidLookup ||
						!fromList
					)
						return unavailable;
				}
				const earlier = caseListStepSession(doc, menu, {
					menuSelections,
					caseDatabase: snapshot,
					session,
				});
				if (
					!(await observeLookup(
						receipt,
						earlier.chosenCaseIds,
						earlier.selectedCases,
						lookupCounts,
					))
				)
					return unavailable;
			}
		}
		const resolve = (choices: FormOpeningProjection["choices"]) =>
			entrySessionData(doc, args.form, {
				appId: args.app,
				routeModuleUuid: args.module,
				entryKey: args.entry,
				caseDatabase: snapshot,
				session,
				lookupData,
				boundCases: bound.map((caseId) => ({
					caseId,
					caseName: rows.get(caseId)?.case_name ?? "",
				})),
				menuSelections,
				caseListLookupCounts: lookupCounts,
				heldEntryValues: prior.resolvedEntries,
				entrySupplies,
				caseListSearchText,
				entryChoices: choices.map((choice) => ({
					selectionUuid: choice.selection,
					caseId: choice.caseId,
					caseName: rows.get(choice.caseId)?.case_name ?? "",
				})),
			});
		let choices = prior.choices;
		let reached = resolve(choices);
		const carried = new Map<Uuid, z.infer<typeof manualChoiceSchema>>(
			(args.carried ?? prior.carried ?? []).map((choice) => [
				choice.selection,
				choice,
			]),
		);
		if (args.carried) {
			const manual = new Set(
				formCaseSelections(doc, args.form)
					.filter((row) => row.source.kind === "choose")
					.map((row) => row.uuid),
			);
			if (
				args.carried.length !== carried.size ||
				args.carried.some((choice) => !manual.has(choice.selection))
			)
				return reopen;
		}
		let manual = args.choice;
		const androidEndpointBlankCases =
			prior.androidEndpointBlankCases ?? args.androidEntryPoint?.blankCaseIds;
		while (
			manual ||
			(reached.nextSelection &&
				carried.has(reached.nextSelection.selectionUuid))
		) {
			const next = reached.nextSelection;
			const choice = manual ?? (next && carried.get(next.selectionUuid));
			if (!next || !choice || choice.selection !== next.selectionUuid)
				return reopen;
			const under = next.under && {
				caseType: next.under.caseType,
				caseIds: [next.under.caseId],
				index: next.under.identifier,
			};
			const search = manual?.search;
			if (search) {
				// A signed picker can also be a Basic list asking for a
				// replacement. Only that step can receive its Search result.
				if (
					previous?.pendingSelectionModule !== next.moduleUuid ||
					search.moduleUuid !== next.moduleUuid ||
					androidEndpointBlankCases?.includes(choice.caseId)
				)
					return reopen;
				const localization = effectiveAppLocalization(doc.localization);
				const language = localization.languageOrder.find(
					(tag) => localization.wireCodes[tag] === context.device.appLanguage,
				);
				if (!language) return reopen;
				const { lookup } = prior;
				const membership = await searchClaimSelection(
					{
						doc,
						appId: args.app,
						projectId: context.scope.projectId,
						language,
						identity: context.identity,
						device: atNavigationWidth(context.device, args.navigationWidth),
						deviceCases: snapshot,
						lookup: {
							...lookup,
							rowsByTable: new Map(
								lookup.definitions.map(({ id }) => [
									id,
									lookup.rowsByTable[id] ?? [],
								]),
							),
						},
						caseTypeSchemas: buildCaseTypeMap(doc),
						timeZone: openingDeviceTimeZone(args.viewerTimeZone),
						restoreScope: context.restoreScope,
						selections: menuSelections,
					},
					{ ...search, caseIds: [choice.caseId] },
					{
						routeModuleUuid: args.module,
						chosenCaseIds: next.chosenCaseIds,
						sessionData: reached.data,
						under: next.under,
					},
				);
				// Narrow the selectable rows *after* the server's result limit
				// and the Search datum. A supporting or request-only case can
				// be in the response without being offered to the worker.
				const [offered] = await context.store.query({
					...membership.query,
					caseIds: [choice.caseId],
				});
				if (
					offered?.heldOnDevice === undefined ||
					offered.case_id !== choice.caseId ||
					offered.case_type !== search.caseType
				)
					return reopen;
				if (operation === "claim") {
					// A sibling session may already have restored the result. Only
					// an unheld case needs a claim. The store rechecks membership
					// in the same transaction as the write.
					const posted = offered.heldOnDevice
						? { created: [], alreadyClaimed: [] }
						: await context.store.claimCases({
								appId: args.app,
								caseIds: [choice.caseId],
								fromSearches: [membership],
								expectedAppMutationSeq: audience.revision,
							});
					return {
						kind: "claim-result",
						claim: { kind: "claimed", ...posted },
					} as const;
				}
				if (!offered.heldOnDevice) return reopen;
				if (!rows.has(choice.caseId)) {
					// A claim posted at Results may have brought new cases onto
					// the device. Keep the earlier values and submitted patches
					// exactly as signed. Only the worker's restore can add rows.
					const current = await readCaseDatabaseSnapshot(context.store, {
						appId: args.app,
						restoreScope: context.restoreScope,
					});
					const skip = new Set([
						...(snapshot.unsyncedReceivedCaseIds ?? []),
						...(androidEndpointBlankCases ?? []),
					]);
					const added = current.rows.filter(
						(row) => !rows.has(row.case_id) && !skip.has(row.case_id),
					);
					const ids = new Set(added.map((row) => row.case_id));
					if (!ids.has(choice.caseId)) return reopen;
					for (const row of added) rows.set(row.case_id, row);
					snapshot = {
						...snapshot,
						rows: [...snapshot.rows, ...added],
						indices: [
							...snapshot.indices,
							...current.indices.filter((edge) => ids.has(edge.case_id)),
						],
						propertyTypes: {
							...current.propertyTypes,
							...snapshot.propertyTypes,
						},
					};
					prior = { ...prior, cases: openingCaseData(snapshot) };
				}
				if (restoredTypeOf(choice.caseId) !== offered.case_type) return reopen;
			}
			const opensBlank =
				manual === undefined &&
				androidEndpointBlankCases?.includes(choice.caseId);
			const expected =
				manual === undefined
					? automatic?.choices.get(choice.selection)
					: undefined;
			// Web Apps may already have asked for a replacement on a list
			// shared by all the menu's forms. It must pass the normal list
			// check. Only the original ID can use an automatic carry.
			if (
				expected !== undefined &&
				expected !== choice.caseId &&
				(keepsResult ||
					sharedMenuChoice(doc, args.form, args.module)?.selection !==
						choice.selection)
			)
				return reopen;
			let automaticCarry =
				expected === choice.caseId && rows.has(choice.caseId);
			if (
				automaticCarry &&
				keepsResult &&
				!automatic?.previousPrefix &&
				next.under
			) {
				// A linked child stays under the matched parent. Supplying
				// another household cannot change where the child belongs.
				const parent = next.under;
				const step = formCaseSelections(doc, args.form).find(
					(row) => row.uuid === choice.selection,
				)?.source;
				automaticCarry =
					step?.kind === "choose" &&
					step.under !== undefined &&
					automatic?.choices.get(step.under.selection) === parent.caseId &&
					snapshot.indices.some(
						(edge) =>
							edge.case_id === choice.caseId &&
							edge.depth === 1 &&
							edge.identifier === parent.identifier &&
							edge.ancestor_id === parent.caseId,
					);
			}
			// Android keeps the rewound ID. Formplayer rebuilds the original
			// datum and looks up the ID in that list, even after a claim.
			const kept =
				opensBlank ||
				(automaticCarry && keepsResult) ||
				(search !== undefined &&
					platformRules.searchChoiceRewind === "keep-result") ||
				(await chosenAvailable(
					next.moduleUuid,
					[choice.caseId],
					under,
					!implicit || menuEntriesAreAdvanced(doc, args.module),
					next.chosenCaseIds,
					manual === undefined && !automaticCarry ? "submitted" : undefined,
				));
			if (
				manual === undefined &&
				restartRefusedChoice(
					kept,
					automaticCarry,
					choice.selection,
					choice.caseId,
				)
			) {
				carried.clear();
				break;
			}
			if (search && kept !== true)
				return {
					...notSelectable(
						kept || { filterDraws: false },
						"form-step",
						next.moduleUuid,
					),
					searchRewind: true,
				} as const;
			if (kept === false) return reopen;
			if (kept !== true)
				return notSelectable(kept, "form-step", next.moduleUuid);
			if (choice.androidLookup) {
				const command = choice.androidLookup.command;
				const ownsChoice =
					command === undefined ||
					(command.kind === "form" &&
						command.module === args.module &&
						command.form === args.form) ||
					(command.kind === "search" &&
						command.module === next.moduleUuid &&
						command.forForm?.module === args.module &&
						command.forForm?.form === args.form);
				if (
					choice.androidLookup.moduleUuid !== next.moduleUuid ||
					!ownsChoice ||
					!(await observeLookup(
						choice.androidLookup,
						next.chosenCaseIds,
						reached.selectedCases,
						lookupCounts,
					))
				)
					return unavailable;
			}
			choices = [
				...choices,
				{ selection: choice.selection, caseId: choice.caseId },
			];
			carried.delete(choice.selection);
			manual = undefined;
			prior = {
				...prior,
				resolvedEntries: reached.resolvedEntryValues ?? prior.resolvedEntries,
			};
			reached = resolve(choices);
		}
		const ownCaseId = own && reached.reachedCaseIds.get(own.uuid);
		// A walked case form is complete only once its own case is reached.
		const caseForm = owner.type === "followup" || owner.type === "close";
		if (
			!reached.nextSelection &&
			caseForm &&
			entrySelectionSettings(owner) === undefined &&
			!ownCaseId &&
			bound.length === 0
		)
			return reopen;
		const primaryCaseIds = ownCaseId ? [ownCaseId] : bound;
		const calculationSearches = previous
			? previous.calculationSearches
			: (args.calculationSearches ??
				(formOpeningSearches(doc, args.form, args.module).size > 0
					? []
					: undefined));
		/* The registration a menu offers only after its Search found nothing
		 * opens on that empty Search alone, whatever the request names. */
		const offeredOnEmpty =
			!previous &&
			afterEmptySearchRegistrationFormOf(doc, args.module) === args.form;
		const openingSearches =
			(calculationSearches?.length || offeredOnEmpty) && !args.restore
				? await readSubmissionSearchFrames({
						doc,
						appId: args.app,
						formUuid: args.form,
						moduleUuid: args.module,
						device,
						personaUuid: args.persona,
						references: calculationSearches,
						openedCases: { ...parentChoices, [args.module]: primaryCaseIds },
					})
				: undefined;
		const viewerTimeZone = () => openingDeviceTimeZone(args.viewerTimeZone);
		const startingDevice = atNavigationWidth(device, args.navigationWidth);
		/* A rerun past a registration's return runs the Search from its
		 * starting values (`useRegistrationReturnSearch.ts`); its answers are
		 * those the opening works out for that menu over its own records. */
		for (const search of openingSearches ?? []) {
			if (!search.fromStart) continue;
			const starting = await evaluateOpeningSearchAnswers({
				doc,
				form: args.form,
				module: args.module,
				startingFor: search.menu,
				device: startingDevice,
				viewerTimeZone: viewerTimeZone(),
				identity: context.identity,
				lookup: lookupData,
				cases: snapshot,
				parentChoices,
			});
			if (
				starting === undefined ||
				!holdsStartingSearchAnswers(doc, search.menu, search.answers, starting)
			)
				return reopen;
		}
		const completedSearchAnswers = openingSearches
			? Object.fromEntries(
					openingSearches.map(({ menu, answers }) => [menu, answers]),
				)
			: prior.completedSearchAnswers;
		const newStartingSearchAnswers =
			!prior.complete &&
			!reached.nextSelection &&
			!calculationSearches?.length &&
			!prior.endpointSearches?.some((frame) => frame.menu === args.module) &&
			formNeedsStartingSearchAnswers(doc, args.form, args.module)
				? await evaluateOpeningSearchAnswers({
						doc,
						form: args.form,
						module: args.module,
						device: startingDevice,
						viewerTimeZone: viewerTimeZone(),
						identity: context.identity,
						lookup: lookupData,
						cases: snapshot,
						parentChoices,
					})
				: undefined;
		const startingSearchAnswers =
			newStartingSearchAnswers === undefined
				? prior.startingSearchAnswers
				: [...newStartingSearchAnswers];
		const actions =
			!reached.nextSelection && !args.restore
				? await evaluateFormOpeningActions({
						secret,
						doc,
						audience,
						identity: context.identity,
						reached,
						caseIds: primaryCaseIds,
						cases: snapshot,
						lookup: lookupData,
						searches: prior.endpointSearches?.length
							? [
									...prior.endpointSearches,
									...(openingSearches ?? []).filter(
										(candidate) =>
											!prior.endpointSearches?.some(
												({ menu }) => menu === candidate.menu,
											),
									),
								]
							: openingSearches,
						startingSearchAnswers,
						viewerTimeZone: viewerTimeZone(),
						parentChoices,
					})
				: undefined;
		const activity = actions?.activity;
		const projection: FormOpeningProjection = {
			...prior,
			...(!reached.nextSelection && {
				startedAt: prior.startedAt ?? new Date().toISOString(),
			}),
			...(args.recordSelection && { recordSelection: args.recordSelection }),
			...(args.registrationHost && { registrationHost: args.registrationHost }),
			...(args.firstMenuSupplier && {
				firstMenuSupplier: args.firstMenuSupplier,
			}),
			choices,
			carried: [...carried.values()],
			...(androidEndpointBlankCases && { androidEndpointBlankCases }),
			...(Object.keys(parentChoices).length && { parentChoices }),
			primaryCaseIds,
			calculationSearches,
			completedSearchAnswers,
			startingSearchAnswers,
			caseListSearchText,
			entrySupplies,
			...(activity && { webActivity: activity }),
			...(actions?.caseCreateIds && { caseCreateIds: actions.caseCreateIds }),
			...(actions?.openingCheckpoint && {
				openingCheckpoint: actions.openingCheckpoint,
			}),
			...(submittedCaseIds.size > 0 && {
				submittedCaseIds: [...submittedCaseIds],
			}),
			// The session keeps its records without a prototype; a Server
			// Action answers only with plain objects, so each is copied into one.
			sessionData: { ...reached.data },
			...(reached.reachedCaseIds.size > 0 && {
				reachedCaseIds: [...reached.reachedCaseIds],
			}),
			selectedCases: { ...reached.selectedCases },
			...(reached.nextSelection && {
				pendingSelectionModule: reached.nextSelection.moduleUuid,
			}),
			...(lookupCounts.length && { caseListLookupCounts: lookupCounts }),
			datums: { ...reached.datumsByRef },
			resolvedEntries: { ...reached.resolvedEntryValues },
			...(!reached.nextSelection &&
				!prior.complete &&
				formNeedsWorkerHistory(doc, args.form) && {
					workerIdentity: context.identity,
				}),
			complete: !reached.nextSelection,
		};
		const next = reached.nextSelection && {
			...reached.nextSelection,
			chosenCaseIds: { ...reached.nextSelection.chosenCaseIds },
		};
		const evidence: SignedFormOpening = await signFormOpening(
			secret,
			audience,
			projection,
			// A claim can add rows. Only reuse the immutable data section
			// while it still describes this opening's device.
			previous?.cases === projection.cases ? args.previous : undefined,
		);
		const activityNotice = activity
			? await recordWebActivityOpening(
					audience,
					activity,
					snapshot,
					prior.webActivityRestoreStartedAt ?? Date.now(),
				)
			: undefined;
		return {
			kind: "opening",
			evidence,
			projection,
			next,
			activityNotice,
		} as const;
	} catch (error) {
		if (
			error instanceof InvalidWebActivityWindowError ||
			error instanceof FormEvaluationInputError ||
			error instanceof FlatClosePayloadTooLargeError
		)
			return { kind: "error", message: error.message } as const;
		// SearchFrameUnavailableError is a submission rejection. Preserve
		// its menu and recovery action before handling a general rejection.
		if (error instanceof SearchFrameUnavailableError)
			return {
				kind: "search-unavailable",
				menu: error.menu,
				reason: error.reason,
				message: error.message,
			} as const;
		if (
			error instanceof Error &&
			error.name === "CaptureSubmissionRejectedError"
		)
			return reopen;
		if (operation === "claim")
			return {
				kind: "claim-result",
				claim: searchClaimFailure(error, args.app),
			} as const;
		if (error instanceof AppAccessError)
			return { kind: "error", message: "App not found." } as const;
		if (
			error instanceof SearchChoiceUnavailable ||
			error instanceof CaseSearchUnavailableError
		)
			return reopen;
		const refusal = serverPreviewDataRefusalOf(error);
		if (refusal)
			return { kind: "data-refused", reason: refusal.reason } as const;
		throw error;
	}
}

/** `doc` with `module`'s list filter left out, for the check of a case the
 *  list already showed, on a platform that keeps it as listed. */
function withoutListFilter(doc: BlueprintDoc, module: Uuid): BlueprintDoc {
	const menu = doc.modules[module];
	const config = menu?.caseListConfig;
	if (menu === undefined || config?.filter === undefined) return doc;
	const { filter: _filter, ...unfiltered } = config;
	return settledEditOf(doc, (draft) => {
		draft.modules[module] = { ...menu, caseListConfig: unfiltered };
	});
}

/** Whether a list's filter draws a value anew on each check of a case
 *  (`caseRowDraws.ts`: `random()` and `uuid()`). */
function filterDraws(config: CaseListConfig | undefined): boolean {
	const filter = config?.filter;
	return filter !== undefined && drawsPerCaseRowCheck(filter);
}
