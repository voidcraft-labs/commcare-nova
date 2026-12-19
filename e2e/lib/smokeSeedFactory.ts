import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { UIMessage } from "ai";
import { betterAuth } from "better-auth";
import { sql } from "kysely";
import { v7 as uuidV7 } from "uuid";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	caseChoiceDoc,
	caseChoiceSnapshot,
	choiceUuid,
} from "@/lib/__tests__/caseChoiceFixture";
import { connectSectionForm } from "@/lib/__tests__/connectSectionForm";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	listIconSearchRejection,
	listIconVisits,
	visitActionModule,
} from "@/lib/__tests__/listIconVisits";
import { getAuthDb } from "@/lib/auth/db";
import { ensurePersonalProject } from "@/lib/auth/provisionProject";
import { authMigrateOptions } from "@/lib/auth-migrate-options";
import { withProjectContext } from "@/lib/case-store";
import {
	getCaseStoreDatabase,
	getCaseStorePool,
} from "@/lib/case-store/postgres/connection";
import { commitThreadInputPause } from "@/lib/chat/threadInputRounds";
import {
	createExplicitBlankApp,
	prepareGenesisCandidate,
	writePreparedGenesisInTransaction,
} from "@/lib/db/appGenesis";
import {
	appendSyntheticBatch,
	claimAndReserveRun,
	clearRunLockAndSettle,
	commitGuardedBatch,
	completeAndSettleRun,
	loadAppInTransaction,
} from "@/lib/db/apps";
import { materializeCaseStoreSchemas } from "@/lib/db/materializeCaseStoreSchemas";
import { createReadyAsset } from "@/lib/db/mediaAssets";
import { getAppDb, withAppTx } from "@/lib/db/pg";
import {
	loadThread,
	persistResponseSnapshot,
	upsertThreadTurn,
} from "@/lib/db/threads";
import { writeThreadTranscript } from "@/lib/db/threadTranscript";
import { canonicalLookupTable } from "@/lib/deployment/hqResourceBaseline";
import { setPreviewSearchSettings } from "@/lib/deployment/previewSearchSettings";
import { managedLookupContentOf } from "@/lib/deployment/reading/projectData/lookupTables";
import { planManagedPlaces } from "@/lib/deployment/reading/projectData/places";
import {
	foldDeploymentAttempt,
	recordRemoteResource,
} from "@/lib/deployment/store";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { emptyBlueprintDoc } from "@/lib/doc/scaffolds";
import {
	asUuid,
	type BlueprintDoc,
	type BlueprintDocShape,
	NEW_APP_SETTINGS,
	organizationLevelSchema,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	eq,
	literal,
	sessionUserProperty,
	term,
} from "@/lib/domain/expression";
import {
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { remapAssetRefs } from "@/lib/domain/mediaRefs";
import { asMediaAssetId, gcsObjectKeyFor } from "@/lib/domain/multimedia";
import { proseText } from "@/lib/domain/prose";
import { createManagedLookupTablesInTransaction } from "@/lib/lookup/managed";
import { createLookupRow, createLookupTable } from "@/lib/lookup/service";
import { authorizeLookupWriteInTransaction } from "@/lib/lookup/writerTransaction";
import { amrNb } from "@/lib/media/__tests__/builtFixtures";
import { applyOrganizationCommitIntegrity } from "@/lib/organization/commitIntegrity";
import { writeManagedPlacesInTransaction } from "@/lib/organization/managed";
import { allocatedChildDoc } from "@/lib/preview/app-tests/__tests__/allocatedChild";
import { continueAppTest, startAppTest } from "@/lib/preview/app-tests/service";
import { buildUrl } from "@/lib/routing/location";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";
import { independentChoicesBlueprint } from "../../proof/targeted/documents/independentFormChoices";
import { sharedVisitsBlueprint } from "../../proof/targeted/documents/sharedVisitEntries";
import {
	ANDROID_DEVICE_LOOKUP,
	buildAndroidDeviceLookupBlueprint,
} from "./androidDeviceLookupSeed";
import { APP_NOTICES_SEED, appNoticesEntries } from "./appNoticesSeed";
import { seedBringIn } from "./bringInSeed";
import {
	buildCaseChangesBlueprint,
	CASE_CHANGES_SEED,
	caseChangesRoute,
	caseWriteFieldRoute,
	caseWritesFollowupOperationsRoute,
	identityProjectionRoute,
} from "./caseChangesSeed";
import {
	buildCaseWorkspaceBlueprint,
	CASE_WORKSPACE_SEED,
	caseWorkspaceCaseRows,
	caseWorkspaceHouseholdRows,
	caseWorkspaceRoutes,
	caseWorkspaceVisitRows,
} from "./caseWorkspaceSeed";
import {
	BATCH_DEEP_LINK_SEED,
	buildBatchDeepLinkBlueprint,
	buildDeepLinksBlueprint,
	DEEP_LINKS_SEED,
	deepLinksRoute,
} from "./deepLinksSeed";
import {
	buildFormLinksBlueprint,
	FORM_LINKS_SEED,
	formLinksRoute,
} from "./formLinksSeed";
import {
	buildFormSectionsBlueprint,
	FORM_SECTIONS_SEED,
	formSectionsRoute,
} from "./formSectionsSeed";
import {
	buildFormsReadSearchBlueprint,
	FORMS_READ_SEARCH_SEED,
	formsReadSearchRoutes,
} from "./formsReadSearchSeed";
import { KEPT_BASELINE_SEED } from "./keptBaselineFixture";
import {
	buildKeptBaselineBlueprint,
	keptBaselineRoutes,
	keptBaselineWrite,
} from "./keptBaselineSeed";
import {
	buildLocalizationBlueprint,
	LOCALIZATION_SEED,
} from "./localizationSeed";
import {
	buildManagedDataBlueprint,
	buildManagedDataReaderBlueprint,
	MANAGED_DATA_SEED,
	managedDataLevels,
	managedDataRoutes,
	managedHqPlaces,
	managedHqRows,
	managedHqTable,
} from "./managedDataSeed";
import {
	buildMenuHeldCaseBlueprint,
	MENU_HELD_CASE_SEED,
	menuHeldCaseRoute,
} from "./menuHeldCaseSeed";
import {
	ANDROID_DEEP_LINK_VISIT_SEED,
	buildAndroidDeepLinkVisitBlueprint,
	buildFormRefusedBlueprint,
	buildHereColumnBlueprint,
	buildMixedColumnBlueprint,
	buildPinnedSearchBlueprint,
	buildPreviewAndroidMediaBlueprint,
	buildRegisterFromListBlueprint,
	buildSearchChoiceBlueprint,
	buildSearchClaimBlueprint,
	buildSearchResultsBlueprint,
	buildSearchStartRefusedBlueprint,
	buildSearchValueListBlueprint,
	FORM_REFUSED_SEED,
	formRefusedRoute,
	HERE_COLUMN_SEED,
	hereColumnRoute,
	MIXED_COLUMN_SEED,
	PINNED_SEARCH_SEED,
	PREVIEW_ANDROID_MEDIA_SEED,
	previewAndroidMediaRoute,
	REGISTER_FROM_LIST_SEED,
	registerFromListRoute,
	SEARCH_CHOICE_SEED,
	SEARCH_CLAIM_SEED,
	SEARCH_RESULTS_SEED,
	SEARCH_START_REFUSED_SEED,
	SEARCH_VALUE_LIST_SEED,
	searchChoiceRoute,
	searchStartRefusedRoute,
	searchValueListRoute,
} from "./previewRuntimeSeeds";
import {
	buildJobNoteBlueprint,
	buildPreviousSharedCaseBlueprint,
	buildPreviousTaskBlueprint,
	buildQueuedReportBlueprint,
	PREVIOUS_TASK_SEED,
	previousTaskRoutes,
} from "./previousTaskSeed";
import {
	buildReactProfileBlueprint,
	reactProfileInitialRoute,
	reactProfileRoute,
} from "./reactProfileSeed";
import {
	buildSearchChoicesRefusedBlueprint,
	SEARCH_CHOICES_REFUSED_SEED,
} from "./searchChoicesRefusedSeed";
import {
	buildSearchOrderBlueprint,
	SEARCH_ORDER_SEED,
} from "./searchOrderSeed";
import {
	buildSearchStandingBlueprint,
	SEARCH_STANDING_SEED,
} from "./searchStandingSeed";
import { buildSessionStorageState } from "./session";
import { SMOKE_TEXT } from "./smokeText";
import { buildSortByBlueprint, SORT_BY_SEED, sortByRoute } from "./sortBySeed";
import { seedSourceInventory } from "./sourceInventorySeed";
import { buildVisitReport, visitReport } from "./visitReportSeed";

/** One context per seed process, one actor/Project universe per scenario. */
/** One form taking part in Connect Learn, in an app that runs on Android
 *  only, as every Connect app does. */
export const IDENTITY_MOVES_SEED = {
	appName: "Smoke — Identity moves",
	formName: "Follow-up visit",
} as const;

export const CONNECT_LEARN_SEED = {
	appName: "Community learning",
	moduleName: "Training",
	formName: "Lesson one",
} as const;

export async function smokeSeedEnvironment(secret: string, baseUrl: string) {
	if (!process.env.NOVA_DB_LOCAL_URL)
		throw new Error("Smoke seeding requires the explicit local database URL");
	const pool = await getCaseStorePool();
	const ctx = await betterAuth({
		...authMigrateOptions(pool),
		secret,
		baseURL: baseUrl,
	}).$context;
	return { pool, ctx, secret, baseUrl };
}

export async function createSmokeBuilders(
	environment: Awaited<ReturnType<typeof smokeSeedEnvironment>>,
) {
	const { pool, ctx, secret, baseUrl } = environment;
	const identity = randomUUID();
	const SEED = {
		...SMOKE_TEXT,
		userId: `smoke-${identity}`,
		userEmail: `smoke-${identity}@dimagi.com`,
		viewerUserId: `viewer-${identity}`,
		viewerUserEmail: `viewer-${identity}@dimagi.com`,
	};
	/** Case-aware starter for the organization journey. Its single follow-up form
	 * lets the browser author both fixed-place and reverse-hop case owners after it
	 * has built the location tree; no model call or test-only UI path is involved. */
	function buildOrganizationBlueprint(appId: string) {
		const doc = buildDoc({
			appName: SEED.organizationAppName,
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "case_name", label: "Name" }],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({ kind: "text", id: "note", label: proseText("Note") }),
							],
						},
					],
				},
			],
		});
		return editDoc(doc, (doc) => {
			doc.appId = appId;
		});
	}

	/** A tall, realistic transcript makes the smoke fixture exercise the initial
	 * bottom position instead of accidentally passing because two messages fit in
	 * the rail. The final assistant turn is appended separately through the same
	 * writer a completed run uses. */
	function tallThreadHistory(
		prefix: string,
		firstUserText: string,
	): UIMessage[] {
		const messages: UIMessage[] = [
			{
				id: `${prefix}-user-0`,
				role: "user",
				parts: [{ type: "text", text: firstUserText }],
			},
		];
		for (let turn = 1; turn <= 7; turn++) {
			messages.push(
				{
					id: `${prefix}-assistant-${turn}`,
					role: "assistant",
					parts: [
						{
							type: "text",
							text: `Smoke fixture response ${turn}: I reviewed the requested workflow and updated the app design with the relevant form details.`,
						},
					],
				},
				{
					id: `${prefix}-user-${turn}`,
					role: "user",
					parts: [
						{
							type: "text",
							text: `Smoke fixture follow-up ${turn}: please keep refining this conversation so the transcript remains tall enough to scroll.`,
						},
					],
				},
			);
		}
		return messages;
	}

	/** Each assistant response must first be written by its owning server run.
	 * Incoming history is untrusted, so a fresh thread deliberately drops it. */
	async function seedTallThreadTurn(args: {
		appId: string;
		threadId: string;
		prefix: string;
		firstUserText: string;
		threadType: "build" | "edit";
		projectId: string;
	}) {
		const history = tallThreadHistory(args.prefix, args.firstUserText);
		for (let index = 0; index < history.length; index += 2) {
			const streamId = randomUUID();
			const runId = randomUUID();
			const claimed = await claimAndReserveRun(
				args.appId,
				args.threadType,
				runId,
				SEED.userId,
				0,
				args.projectId,
			);
			const written = await upsertThreadTurn({
				target: { kind: "app", appId: args.appId },
				threadId: args.threadId,
				runId,
				streamId,
				holderNonce: claimed.holderNonce,
				threadType: args.threadType,
				messages: history.slice(0, index + 1),
				expectedProjectId: args.projectId,
			});
			if (!written)
				throw new Error("e2e/seed.ts: thread turn seed write failed");
			const responseMessage = history[index + 1];
			if (responseMessage === undefined) return { streamId, runId, claimed };
			await persistResponseSnapshot({
				target: { kind: "app", appId: args.appId },
				threadId: args.threadId,
				streamId,
				expectedProjectId: args.projectId,
				responseMessage,
				clearMarker: true,
			});
			const released =
				args.threadType === "build"
					? await completeAndSettleRun(args.appId, runId, claimed.holderNonce)
					: await clearRunLockAndSettle(args.appId, runId, claimed.holderNonce);
			if (released !== "owned")
				throw new Error(
					`e2e/seed.ts: thread history lost holder (${released})`,
				);
		}
		throw new Error("e2e/seed.ts: tall history must end with a user message");
	}

	async function assertTallThreadStored(appId: string, threadId: string) {
		const thread = await loadThread(
			{ kind: "app", appId },
			threadId,
			SEED.userId,
		);
		if (
			thread?.messages.length !== 16 ||
			thread.messages.filter((message) => message.role === "assistant")
				.length !== 8
		)
			throw new Error(
				"e2e/seed.ts: tall transcript did not retain every server-authored response",
			);
	}

	async function seedSettledThread(args: {
		appId: string;
		threadId: string;
		prefix: string;
		firstUserText: string;
		finalAssistantText: string;
		threadType: "build" | "edit";
		projectId: string;
	}): Promise<void> {
		const { streamId, runId, claimed } = await seedTallThreadTurn(args);
		const releaseOutcome =
			args.threadType === "build"
				? await completeAndSettleRun(args.appId, runId, claimed.holderNonce)
				: await clearRunLockAndSettle(args.appId, runId, claimed.holderNonce);
		if (releaseOutcome !== "owned") {
			throw new Error(
				`e2e/seed.ts: thread seed lost holder (${releaseOutcome})`,
			);
		}
		await persistResponseSnapshot({
			target: { kind: "app", appId: args.appId },
			threadId: args.threadId,
			streamId,
			expectedProjectId: args.projectId,
			clearMarker: true,
			responseMessage: {
				id: `${args.prefix}-assistant-final`,
				role: "assistant",
				parts: [{ type: "text", text: args.finalAssistantText }],
			},
		});
		await assertTallThreadStored(args.appId, args.threadId);
	}

	/**
	 * A second Project the seeded user owns — the move journey's destination.
	 * Mirrors `ensurePersonalProject`'s shape without the `personal` marker, so the
	 * Project switcher and the placement policy both treat it as an ordinary
	 * shared Project.
	 */
	async function seedMoveDestinationProject(): Promise<string> {
		const db = await getAuthDb();
		const organizationId = randomUUID();
		await db.transaction().execute(async (tx) => {
			await tx
				.insertInto("auth_organization")
				.values({
					id: organizationId,
					name: SEED.moveProjectName,
					slug: `move-destination-${SEED.userId}`,
					logo: null,
					metadata: null,
					createdAt: new Date(),
				})
				.execute();
			await tx
				.insertInto("auth_member")
				.values({
					id: randomUUID(),
					organizationId,
					userId: SEED.userId,
					role: "owner",
					createdAt: new Date(),
				})
				.execute();
		});
		return organizationId;
	}

	const now = new Date();
	// Opaque secret shared between the session row and the cookie.
	const token = randomBytes(32).toString("hex");
	const viewerToken = randomBytes(32).toString("hex");
	const expiresAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);

	// Auth state → Postgres, written through Better Auth's own adapter (same
	// schema config as production via `authMigrateOptions`). `getSession` loads
	// the user by `userId` and the session by its `token` field; the email-domain
	// allowlist only gates user *creation*, so a directly-seeded row reads fine.

	await ctx.adapter.create({
		model: "user",
		forceAllowId: true,
		data: {
			id: SEED.userId,
			name: SEED.userName,
			email: SEED.userEmail,
			emailVerified: true,
			image: null,
			role: "user",
			banned: false,
			createdAt: now,
			updatedAt: now,
			lastActiveAt: now,
		},
	});
	await ctx.adapter.create({
		model: "session",
		data: {
			token,
			userId: SEED.userId,
			expiresAt,
			createdAt: now,
			updatedAt: now,
			ipAddress: "",
			userAgent: "smoke-test",
		},
	});
	await ctx.adapter.create({
		model: "user",
		forceAllowId: true,
		data: {
			id: SEED.viewerUserId,
			name: SEED.viewerUserName,
			email: SEED.viewerUserEmail,
			emailVerified: true,
			image: null,
			role: "user",
			banned: false,
			createdAt: now,
			updatedAt: now,
			lastActiveAt: now,
		},
	});
	await ctx.adapter.create({
		model: "session",
		data: {
			token: viewerToken,
			userId: SEED.viewerUserId,
			expiresAt,
			createdAt: now,
			updatedAt: now,
			ipAddress: "",
			userAgent: "smoke-test-viewer",
		},
	});

	// Personal Project for the seeded user — apps are tenant-scoped by it and the
	// listing reads (P2) query by project_id, so the seeded apps must carry the
	// same Project the user's session resolves to.
	const seedProjectId = await ensurePersonalProject(SEED.userId);
	await ensurePersonalProject(SEED.viewerUserId);
	await ctx.adapter.create({
		model: "member",
		data: {
			organizationId: seedProjectId,
			userId: SEED.viewerUserId,
			role: "viewer",
			createdAt: now,
		},
	});

	const storageState = buildSessionStorageState({ token, secret, baseUrl });
	const viewerStorageState = buildSessionStorageState({
		token: viewerToken,
		secret,
		baseUrl,
	});
	const common = {
		...SEED,
		projectId: seedProjectId,
		baseUrl,
		storageState,
		viewerStorageState,
	};
	const caseStore = await withProjectContext(
		seedProjectId,
		SEED.userId,
		SEED.userId,
	);
	async function seedReactProfile() {
		const { appId, baseSeq } = await createExplicitBlankApp(
			SEED.userId,
			seedProjectId,
			randomUUID(),
			{
				name: "React profile large app",
				status: "complete",
			},
		);
		const fixture = buildReactProfileBlueprint(appId, {
			casePropertyCount:
				process.env.NOVA_REACT_PROFILE_CASE_PROPERTIES === undefined
					? undefined
					: Number(process.env.NOVA_REACT_PROFILE_CASE_PROPERTIES),
		});
		await appendSyntheticBatch({
			appId,
			expectedBaseSeq: baseSeq,
			targetDoc: toPersistableDoc(fixture.doc),
			authority: { kind: "user", actorUserId: SEED.userId },
		});
		return {
			appId,
			moduleUuid: fixture.moduleUuid,
			initialFormUuid: fixture.initialFormUuid,
			initialRoute: reactProfileInitialRoute(appId, fixture),
			targetFormUuid: fixture.targetFormUuid,
			targetFieldUuid: fixture.targetFieldUuid,
			targetRoute: reactProfileRoute(appId, fixture),
		};
	}
	async function seedCaseWorkspace(workspaceProjectId: string) {
		/* Full Search / Results / Details visual-QA fixture. The authored ids and
		 * patient values are stable; the app + case ids are minted by their real
		 * stores and written into seed.json for exact deep links. Materialize before
		 * inserting so the fixture exercises the same schema gate as live case data. */
		const { appId: caseWorkspaceAppId, baseSeq: caseWorkspaceGenesisSeq } =
			await createExplicitBlankApp(
				SEED.userId,
				workspaceProjectId,
				randomUUID(),
				{
					name: CASE_WORKSPACE_SEED.appName,
					status: "complete",
				},
			);
		const caseWorkspaceDoc = toPersistableDoc(
			buildCaseWorkspaceBlueprint(caseWorkspaceAppId),
		);
		await appendSyntheticBatch({
			appId: caseWorkspaceAppId,
			expectedBaseSeq: caseWorkspaceGenesisSeq,
			targetDoc: caseWorkspaceDoc,
			authority: { kind: "user", actorUserId: SEED.userId },
		});
		await materializeCaseStoreSchemas({
			appId: caseWorkspaceAppId,
			blueprint: hydratePersistedBlueprint(caseWorkspaceDoc),
			syncedSeq: caseWorkspaceGenesisSeq + 1,
		});
		const caseStore = await withProjectContext(
			workspaceProjectId,
			SEED.userId,
			SEED.userId,
		);
		const caseWorkspaceCaseIds: string[] = [];
		for (const row of caseWorkspaceCaseRows()) {
			const inserted = await caseStore.insert({
				appId: caseWorkspaceAppId,
				row,
			});
			caseWorkspaceCaseIds.push(inserted.caseId);
		}
		// These rows represent storage already present before the Time cutover.
		// The migration test proves how the old schema populates this metadata.
		await (await getCaseStoreDatabase())
			.updateTable("cases")
			.set({
				legacy_time_tags: sql<string>`jsonb_build_object('next_dose', properties->'next_dose')`,
			})
			.where("app_id", "=", caseWorkspaceAppId)
			.where("case_id", "in", caseWorkspaceCaseIds)
			.execute();
		const firstCaseId = caseWorkspaceCaseIds[0];
		if (!firstCaseId) {
			throw new Error("e2e/seed.ts: patient workspace seeded no case rows");
		}
		/* The grouped module's own population. Households land first so their
		 * minted ids can be the visits' `parent` connection — the same edge
		 * `string(./index/parent)` reads on the device. */
		const householdIds: string[] = [];
		for (const row of caseWorkspaceHouseholdRows()) {
			const inserted = await caseStore.insert({
				appId: caseWorkspaceAppId,
				row,
			});
			householdIds.push(inserted.caseId);
		}
		for (const row of caseWorkspaceVisitRows(householdIds)) {
			await caseStore.insert({ appId: caseWorkspaceAppId, row });
		}
		/* One Project data table for the smoke's primary gesture: open the
		 * workspace, open the table, then bind a select to a column of it. Written
		 * through the real service so its counters, order keys, and revisions are
		 * the ones a live table has — a hand-inserted row would let the workspace
		 * read a table no writer could have produced. */
		const lookupScope = {
			projectId: workspaceProjectId,
			actorId: SEED.userId,
			role: "owner" as const,
		};
		const referralTable = await createLookupTable(lookupScope, {
			name: CASE_WORKSPACE_SEED.lookupTableName,
			tag: CASE_WORKSPACE_SEED.lookupTableTag,
			columns: [
				{
					wireName: "code",
					label: CASE_WORKSPACE_SEED.lookupValueColumnLabel,
					dataType: "text",
				},
				{
					wireName: "destination",
					label: CASE_WORKSPACE_SEED.lookupLabelColumnLabel,
					dataType: "text",
				},
				{
					wireName: "opening_time",
					label: CASE_WORKSPACE_SEED.lookupTimeColumnLabel,
					dataType: "time",
				},
				{
					// Valid Project data with an export name worker expressions cannot read.
					wireName: "最近确认",
					label: CASE_WORKSPACE_SEED.lookupDatetimeColumnLabel,
					dataType: "datetime",
				},
			],
		});
		const referralColumns = referralTable.columns;
		let referralRevision = referralTable.tableRevision;
		for (const [code, destination] of [
			["chc", "Community health centre"],
			["dh", "District hospital"],
		] as const) {
			const receipt = await createLookupRow(lookupScope, {
				tableId: referralTable.id,
				expectedTableRevision: referralRevision,
				toIndex: 0,
				values: {
					[referralColumns[0].id]: code,
					[referralColumns[1].id]: destination,
					[referralColumns[2].id]: "09:30:00.125+05:30",
					[referralColumns[3].id]: "2026-07-26T14:45:00-04:00",
				},
			});
			referralRevision = receipt.tableRevision;
		}
		/* A second, intentionally row-less table guards the zero-row authoring
		 * contract: its schema remains visible and selectable even before the
		 * first row is added. */
		await createLookupTable(lookupScope, {
			name: CASE_WORKSPACE_SEED.emptyLookupTableName,
			tag: CASE_WORKSPACE_SEED.emptyLookupTableTag,
			columns: [
				{
					wireName: "tier",
					label: CASE_WORKSPACE_SEED.emptyLookupColumnLabel,
					dataType: "text",
				},
			],
		});

		const caseWorkspace = {
			appId: caseWorkspaceAppId,
			moduleUuid: CASE_WORKSPACE_SEED.moduleUuid,
			caseType: CASE_WORKSPACE_SEED.caseType,
			columnUuids: CASE_WORKSPACE_SEED.columns,
			searchInputUuids: CASE_WORKSPACE_SEED.searchInputs,
			tile: CASE_WORKSPACE_SEED.tile,
			caseIds: caseWorkspaceCaseIds,
			caseCount: caseWorkspaceCaseIds.length,
			routes: caseWorkspaceRoutes(caseWorkspaceAppId, firstCaseId),
		};
		return caseWorkspace;
	}

	/** Install one fixture blueprint into a fresh app and materialize its
	 * case schema, as live case data requires before any row lands. */
	/**
	 * A follow-up form whose own case change a publish recorded in the form's
	 * Case Management settings. The held place is in the app's first revision,
	 * so the fold baseline that revision writes is the latest recording of it,
	 * as a published app's recordings are. Its one write saves the `village`
	 * answer as it is; a calculation over that answer is something Case
	 * Management can't save, which moves the change.
	 */
	async function seedIdentityMoves() {
		const appId = randomUUID();
		const built = buildDoc({
			appName: IDENTITY_MOVES_SEED.appName,
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: "Name" },
						{ name: "village", label: "Village" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: IDENTITY_MOVES_SEED.formName,
							type: "followup",
							fields: [
								f({
									kind: "text",
									id: "village",
									label: proseText("Village"),
									caseWrite: { caseType: "patient", property: "village" },
								}),
							],
						},
					],
				},
			],
		});
		const moduleUuid = built.moduleOrder[0];
		const formUuid =
			moduleUuid === undefined ? undefined : built.formOrder[moduleUuid]?.[0];
		const own =
			formUuid === undefined
				? undefined
				: built.forms[formUuid]?.caseOperations?.find(
						(operation) => operation.action === "own",
					);
		if (moduleUuid === undefined || formUuid === undefined || own === undefined)
			throw new Error(
				"The identity-moves fixture needs a follow-up form with its own case.",
			);
		const doc = editDoc(built, (doc) => {
			doc.appId = appId;
			const held = doc.forms[formUuid]?.caseOperations?.find(
				(operation) => operation.uuid === own.uuid,
			);
			if (held === undefined)
				throw new Error("The identity-moves fixture lost its own case.");
			held.placement = { kind: "basic", slot: "own" };
		});
		const candidate = prepareGenesisCandidate({
			appId,
			projectId: seedProjectId,
			mutations: diffDocsToMutations(emptyBlueprintDoc(appId), doc),
		});
		await withAppTx((tx) =>
			writePreparedGenesisInTransaction(tx, {
				candidate,
				actorUserId: SEED.userId,
				runId: randomUUID(),
				status: "complete",
			}),
		);
		return {
			appId,
			route: buildUrl(`/build/${appId}`, {
				kind: "form-operations",
				moduleUuid,
				formUuid,
				operationUuid: own.uuid,
			}),
		};
	}

	/* `build` hands back what is stored: its structure, read once into the
	 * persisted shape. */
	async function seedRuntimeApp(
		name: string,
		build: (appId: string) => BlueprintDocShape,
	) {
		const { appId, baseSeq } = await createExplicitBlankApp(
			SEED.userId,
			seedProjectId,
			randomUUID(),
			{ name, status: "complete" },
		);
		const blueprint = toPersistableDoc(build(appId));
		await appendSyntheticBatch({
			appId,
			expectedBaseSeq: baseSeq,
			targetDoc: blueprint,
			authority: { kind: "user", actorUserId: SEED.userId },
		});
		await materializeCaseStoreSchemas({
			appId,
			blueprint: hydratePersistedBlueprint(blueprint),
			syncedSeq: baseSeq + 1,
		});
		return appId;
	}

	async function seedJobLink(
		link: Parameters<typeof buildJobNoteBlueprint>[1],
	) {
		const appId = await seedRuntimeApp("Job notes", (id) =>
			buildJobNoteBlueprint(id, link),
		);
		const jobs = ["Valve", "Pipe"];
		if (link === "filtered" || link === "filtered-form-only") jobs.push("Pump");
		for (const name of jobs) {
			await caseStore.insert({
				appId,
				row: {
					case_type: link === "mixed" && name === "Valve" ? "repair" : "job",
					case_name: name,
					status: "open",
					properties: { note: `${name} inspection` },
				},
			});
		}
		return { appId };
	}

	async function seedPreviousSharedCase(
		extraChoice: Parameters<typeof buildPreviousSharedCaseBlueprint>[1],
		completionList?: Parameters<typeof buildPreviousSharedCaseBlueprint>[2],
	) {
		const appId = await seedRuntimeApp("Shared visits", (id) =>
			buildPreviousSharedCaseBlueprint(id, extraChoice, completionList),
		);
		await caseStore.insert({
			appId,
			row: {
				case_type: "clinic",
				case_name: "Clinic",
				status: "open",
				properties: completionList === "mixed" ? { note: "Clinic note" } : {},
			},
		});
		if (completionList === "mixed") return { appId };
		for (const name of ["First visit", "Second visit"]) {
			await caseStore.insert({
				appId,
				row: {
					case_type: "visit",
					case_name: name,
					status: "open",
					properties: { note: "Open" },
				},
			});
		}
		return { appId };
	}

	async function seedAllocatedChild(menu: "shared list" | "separate Browse") {
		const appId = await seedRuntimeApp("Episode review", (id) => {
			const { doc, episodes } = allocatedChildDoc(id);
			if (menu !== "separate Browse") return doc;
			// In a Basic menu, Browse and the forms share their first
			// case. Here the form command precedes its own case list.
			return editDoc(doc, (doc) => {
				doc.modules[episodes].heldKind = "advanced";
				doc.modules[episodes].caseListMenuItem = { label: "Browse" };
			});
		});
		await caseStore.insert({
			appId,
			row: {
				case_type: "household",
				case_name: "Cedar",
				status: "open",
				properties: {},
			},
		});
		await caseStore.insert({
			appId,
			row: {
				case_type: "episode",
				case_name: "Open episode",
				status: "open",
				properties: { note: "Awaiting review" },
			},
		});
		return { appId };
	}

	async function seedBatchDeepLink(
		search: Parameters<typeof buildBatchDeepLinkBlueprint>[1],
	) {
		const seed = BATCH_DEEP_LINK_SEED;
		const appId = await seedRuntimeApp(seed.appName, (appId) =>
			buildBatchDeepLinkBlueprint(appId, search),
		);
		if (search === "filtered") {
			const settings = await setPreviewSearchSettings(
				{ appId, projectId: seedProjectId },
				SEED.userId,
				{ kind: "local" },
				"0",
				{ propertyMatchers: { ignoredText: [], fuzzyProperties: [] } },
			);
			if (settings.kind !== "saved")
				throw new Error("Could not confirm the Search matcher.");
		}
		for (const name of ["Alpha", "Bravo", "Control"])
			await caseStore.insert({
				appId,
				row: {
					case_type: seed.caseType,
					case_name: name,
					status: "open",
					properties:
						search === "filtered"
							? { region: name === "Alpha" ? "south" : "north" }
							: {},
				},
			});
		return {
			appId,
			route: `${deepLinksRoute(appId)}/${seed.entryPointUuid}`,
		};
	}

	async function seedOpen() {
		const { appId: openAppId } = await createExplicitBlankApp(
			SEED.userId,
			seedProjectId,
			randomUUID(),
			{
				name: SEED.openAppName,
				status: "complete",
			},
		);

		return { openAppId };
	}
	const builders = {
		"source-inventory": async () => ({
			sourceInventory: await seedSourceInventory(
				seedProjectId,
				SEED.userId,
				token,
			),
		}),
		auth: async () => {
			return {};
		},
		settings: async () => {
			const boundary = new Date("2026-01-02T00:30:00Z");
			const lastUsedAt = new Date();
			await ctx.adapter.create({
				model: "apikey",
				data: {
					name: "Clock check",
					referenceId: SEED.userId,
					key: randomBytes(32).toString("hex"),
					start: "nova_clock",
					permissions: JSON.stringify({ scope: ["nova.read"] }),
					createdAt: boundary,
					updatedAt: boundary,
					lastRequest: lastUsedAt,
					expiresAt: new Date("2090-01-01T00:00:00Z"),
					enabled: true,
					rateLimitEnabled: false,
					requestCount: 0,
				},
			});
			const clientId = randomUUID();
			await ctx.adapter.create({
				model: "oauthClient",
				data: {
					clientId,
					name: "Calendar check",
					redirectUris: ["http://localhost/callback"],
					tokenEndpointAuthMethod: "none",
					createdAt: boundary,
				},
			});
			await ctx.adapter.create({
				model: "oauthConsent",
				data: {
					clientId,
					userId: SEED.userId,
					scopes: ["nova.read"],
					createdAt: boundary,
					updatedAt: boundary,
				},
			});
			return { lastUsedAt: lastUsedAt.toISOString() };
		},
		open: seedOpen,
		"app-tests": async () => {
			const { appId, baseSeq } = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{ name: "Worker visits", status: "complete" },
			);
			const property = asUuid(randomUUID()),
				role = asUuid(randomUUID()),
				worker = asUuid(randomUUID());
			const built = buildDoc({
				appId,
				appName: "Worker visits",
				modules: [
					{
						name: "Visits",
						forms: [
							{
								name: "Record visit",
								type: "survey",
								fields: [
									f({
										id: "note",
										kind: "text",
										label: "Visit note",
										required: "true()",
									}),
								],
							},
						],
					},
				],
			});
			const moduleUuid = built.moduleOrder[0];
			const doc = editDoc(built, (doc) => {
				doc.userProperties = {
					[property]: {
						uuid: property,
						slug: "role_code",
						label: "Role",
						required: true,
					},
				};
				doc.userPropertyOrder = [property];
				doc.userTypes = {
					[role]: {
						uuid: role,
						name: "Visitor",
						values: { [property]: "visitor" },
					},
				};
				doc.userTypeOrder = [role];
				doc.personas = {
					[worker]: { uuid: worker, name: "Visit worker", userTypeUuid: role },
				};
				doc.personaOrder = [worker];
				// Authored assignment structure without invented deployment places.
				// The worker can enter its role menu, while Preview explains the gap.
				const level = asUuid(randomUUID());
				doc.organizationLevels = {
					[level]: organizationLevelSchema.parse({
						uuid: level,
						code: "clinic",
						name: "Clinic",
						caseFlow: {
							workers: "assigned",
							ownsCases: true,
							descendantCases: { kind: "none" },
						},
						addressBook: { reach: "own-branch" },
					}),
				};
				doc.organizationLevelOrder = [level];
				doc.modules[moduleUuid].displayCondition = eq(
					term(sessionUserProperty(property)),
					literal("visitor"),
				);
			});
			await appendSyntheticBatch({
				appId,
				expectedBaseSeq: baseSeq,
				targetDoc: toPersistableDoc(doc),
				authority: { kind: "user", actorUserId: SEED.userId },
			});
			const scope = {
				appId,
				projectId: seedProjectId,
				actorUserId: SEED.userId,
			};
			let test = await startAppTest(scope, {
				requestId: randomUUID(),
				expectedBlueprintSeq: baseSeq + 1,
				input: { purpose: "Reach visit collection as the saved worker." },
			});
			test = await continueAppTest(scope, {
				testId: test.testId,
				requestId: randomUUID(),
				expectedStep: test.step,
				action: { kind: "identity", personaUuid: worker },
			});
			test = await continueAppTest(scope, {
				testId: test.testId,
				requestId: randomUUID(),
				expectedStep: test.step,
				action: { kind: "menu", moduleUuid },
			});
			await continueAppTest(scope, {
				testId: test.testId,
				requestId: randomUUID(),
				expectedStep: test.step,
				action: { kind: "finish" },
			});
			return { appId };
		},
		"app-list": async () => ({
			...(await seedOpen()),
			moveDestinationProjectId: await seedMoveDestinationProject(),
		}),
		organization: async () => {
			const { appId, baseSeq } = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{
					name: SEED.organizationAppName,
					status: "complete",
				},
			);
			const organizationDoc = buildOrganizationBlueprint(appId);
			await appendSyntheticBatch({
				appId,
				expectedBaseSeq: baseSeq,
				targetDoc: toPersistableDoc(organizationDoc),
				authority: { kind: "user", actorUserId: SEED.userId },
			});
			const moduleUuid = organizationDoc.moduleOrder[0];
			const formUuid = organizationDoc.formOrder[moduleUuid]?.[0];
			if (moduleUuid === undefined || formUuid === undefined) {
				throw new Error("Organization smoke fixture has no follow-up form.");
			}

			return {
				organizationAppId: appId,
				organizationCaseChangeRoute: buildUrl(`/build/${appId}`, {
					kind: "form-operations",
					moduleUuid,
					formUuid,
				}),
			};
		},
		workspace: async () => {
			return { caseWorkspace: await seedCaseWorkspace(seedProjectId) };
		},
		"automatic-case-selection": async () => {
			const name = "Batch case selection";
			const menus = [
				{ name: "All batch cases", maximum: 51, type: "member" },
				{ name: "Too many batch cases", maximum: 50, type: "member" },
				{ name: "No batch cases", maximum: 50, type: "vacancy" },
			];
			const built: { firstMenu?: BlueprintDoc["moduleOrder"][number] } = {};
			const appId = await seedRuntimeApp(name, (appId) => {
				const doc = buildDoc({
					appId,
					appName: name,
					appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
					caseTypes: [
						{ name: "member", properties: [] },
						{ name: "vacancy", properties: [] },
					],
					modules: menus.map(({ name, maximum, type }) => ({
						name,
						caseType: type,
						caseListConfig: {
							...caseListConfig([{ field: "case_name", header: "Name" }]),
							selection: { kind: "multiple", maximum, autoSelect: true },
						},
						forms: [
							{
								name: "Review group",
								type: "followup",
								fields: [f({ kind: "text", id: "review", label: "Review" })],
							},
							{
								name: "Close group",
								type: "close",
								fields: [
									f({ kind: "hidden", id: "ready", calculate: "'yes'" }),
								],
							},
						],
					})),
				});
				built.firstMenu = doc.moduleOrder[0];
				return doc;
			});
			const firstMenuUuid = built.firstMenu;
			if (firstMenuUuid === undefined)
				throw new Error("The batch case selection fixture has no menu.");
			const caseIds: string[] = [];
			for (let index = 0; index < 51; index++) {
				const saved = await caseStore.insert({
					appId,
					row: {
						case_type: "member",
						case_name: `Member ${51 - index}`,
						status: "open",
						properties: {},
					},
				});
				caseIds.push(saved.caseId);
			}
			return {
				automaticCaseSelection: {
					appId,
					caseIds,
					/** "All batch cases", the first menu's case list. */
					firstMenuCaseList: buildUrl(`/build/${appId}`, {
						kind: "cases",
						moduleUuid: firstMenuUuid,
					}),
				},
			};
		},
		"bounded-flat-close": async () => {
			const apps = [];
			const scenarios = [
				[false, "close"],
				[true, "close"],
				[false, "followup"],
				[true, "followup"],
			] as const;
			for (const [autoSelect, type] of scenarios) {
				const name = `${autoSelect ? "Automatic" : "Manual"} flat ${type}`;
				const formName =
					type === "close" ? "Close these records" : "Review these records";
				const appId = await seedRuntimeApp(name, (appId) =>
					buildDoc({
						appId,
						appName: name,
						appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
						caseTypes: [{ name: "member", properties: [] }],
						modules: [
							{
								name: "Member records",
								caseType: "member",
								caseListConfig: {
									...caseListConfig([{ field: "case_name", header: "Name" }]),
									selection: {
										kind: "multiple",
										maximum: 101,
										...(autoSelect && { autoSelect: true }),
									},
								},
								forms: [
									{
										name: formName,
										type,
										postSubmit: "app_home",
										fields:
											type === "close"
												? [
														f({
															kind: "hidden",
															id: "ready",
															calculate: "'yes'",
														}),
													]
												: [
														f({
															kind: "text",
															id: "outcome",
															label: "Outcome",
														}),
														f({
															kind: "text",
															id: "recommendation",
															required: autoSelect
																? "true()"
																: "#form/outcome = 'Reviewed'",
															label: "Recommendation",
														}),
													],
									},
								],
							},
						],
					}),
				);
				const caseIds: string[] = [];
				for (let index = 0; index < 101; index++) {
					const saved = await caseStore.insert({
						appId,
						row: {
							case_type: "member",
							case_name: `Member ${index + 1}`,
							status: "open",
							properties: {},
						},
					});
					caseIds.push(saved.caseId);
				}
				apps.push({
					appId,
					caseIds,
					autoSelect,
					formName,
					closes: type === "close",
				});
			}
			return { boundedFlatCloseApps: apps };
		},
		"case-changes": async () => {
			const { appId: caseChangesAppId, baseSeq: caseChangesGenesisSeq } =
				await createExplicitBlankApp(SEED.userId, seedProjectId, randomUUID(), {
					name: CASE_CHANGES_SEED.appName,
					status: "complete",
				});
			const caseChangesLookup = await createLookupTable(
				{
					projectId: seedProjectId,
					actorId: SEED.userId,
					role: "owner",
				},
				{
					name: "Case change flags",
					tag: "case_change_flags",
					columns: [
						{
							wireName: "status",
							label: "Status",
							dataType: "text",
						},
					],
				},
			);
			const caseChangesLookupColumn = caseChangesLookup.columns[0];
			if (caseChangesLookupColumn === undefined) {
				throw new Error("e2e/seed.ts: case-change lookup seeded no column");
			}
			const caseChangesDoc = toPersistableDoc(
				buildCaseChangesBlueprint(caseChangesAppId, {
					tableId: caseChangesLookup.id,
					columnId: caseChangesLookupColumn.id,
				}),
			);
			await appendSyntheticBatch({
				appId: caseChangesAppId,
				expectedBaseSeq: caseChangesGenesisSeq,
				targetDoc: caseChangesDoc,
				authority: { kind: "user", actorUserId: SEED.userId },
			});
			await materializeCaseStoreSchemas({
				appId: caseChangesAppId,
				blueprint: hydratePersistedBlueprint(caseChangesDoc),
				syncedSeq: caseChangesGenesisSeq + 1,
			});
			const caseChangesPatient = await caseStore.insert({
				appId: caseChangesAppId,
				row: {
					case_type: CASE_CHANGES_SEED.caseType,
					case_name: "Smoke patient",
					status: "open",
					properties: { last_note: "Before submission" },
				},
			});
			return {
				caseChanges: {
					appId: caseChangesAppId,
					route: caseChangesRoute(caseChangesAppId),
					identityProjectionRoute: identityProjectionRoute(caseChangesAppId),
					followupWriteRoute: caseWriteFieldRoute(caseChangesAppId, "followup"),
					followupOperationsRoute:
						caseWritesFollowupOperationsRoute(caseChangesAppId),
					registrationWriteRoute: caseWriteFieldRoute(
						caseChangesAppId,
						"registration",
					),
					caseId: caseChangesPatient.caseId,
				},
			};
		},
		"form-links": async () => {
			const { appId: formLinksAppId, baseSeq: formLinksGenesisSeq } =
				await createExplicitBlankApp(SEED.userId, seedProjectId, randomUUID(), {
					name: FORM_LINKS_SEED.appName,
					status: "complete",
				});
			const formLinksDoc = toPersistableDoc(
				buildFormLinksBlueprint(formLinksAppId),
			);
			await appendSyntheticBatch({
				appId: formLinksAppId,
				expectedBaseSeq: formLinksGenesisSeq,
				targetDoc: formLinksDoc,
				authority: { kind: "user", actorUserId: SEED.userId },
			});
			await materializeCaseStoreSchemas({
				appId: formLinksAppId,
				blueprint: hydratePersistedBlueprint(formLinksDoc),
				syncedSeq: formLinksGenesisSeq + 1,
			});
			const formLinksPatient = await caseStore.insert({
				appId: formLinksAppId,
				row: {
					case_type: FORM_LINKS_SEED.caseType,
					case_name: FORM_LINKS_SEED.caseName,
					status: "open",
					properties: { [FORM_LINKS_SEED.property]: "Before submission" },
				},
			});
			return {
				formLinks: {
					appId: formLinksAppId,
					route: formLinksRoute(formLinksAppId),
					caseId: formLinksPatient.caseId,
				},
			};
		},
		"case-choices": async () => {
			const { appId, baseSeq } = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{ name: "Clinic attendance", status: "complete" },
			);
			const doc = editDoc(caseChoiceDoc(), (doc) => {
				doc.appId = appId;
			});
			const blueprint = toPersistableDoc(doc);
			await appendSyntheticBatch({
				appId,
				expectedBaseSeq: baseSeq,
				targetDoc: blueprint,
				authority: { kind: "user", actorUserId: SEED.userId },
			});
			await materializeCaseStoreSchemas({
				appId,
				blueprint: hydratePersistedBlueprint(blueprint),
				syncedSeq: baseSeq + 1,
			});
			const rows = caseChoiceSnapshot().rows;
			const ids = new Map(rows.map((row) => [row.case_id, randomUUID()]));
			for (const row of rows)
				await caseStore.insert({
					appId,
					row: {
						case_id: ids.get(row.case_id),
						case_type: row.case_type,
						case_name: row.case_name,
						status: row.status,
						parent_case_id: row.parent_case_id
							? ids.get(row.parent_case_id)
							: null,
						properties: row.properties,
					},
				});
			const route = (module: string, form?: string, field?: string) =>
				buildUrl(
					`/build/${appId}`,
					form
						? {
								kind: "form",
								moduleUuid: choiceUuid(module),
								formUuid: choiceUuid(form),
								...(field ? { selectedUuid: choiceUuid(field) } : {}),
							}
						: { kind: "module", moduleUuid: choiceUuid(module) },
				);
			return {
				caseChoices: {
					appId,
					routes: {
						directory: route("directory-module", "directory"),
						clinic: route("directory-module", "directory", "clinic"),
						attendance: route("attendance-module"),
					},
				},
			};
		},

		"job-note-link": () => seedJobLink("implicit"),
		"job-repair-link": () => seedJobLink("mixed"),
		"job-filtered-link": () => seedJobLink("filtered"),
		"job-form-only-link": () => seedJobLink("filtered-form-only"),
		"job-self-link": () => seedJobLink("this-form"),
		"queued-report": async () => ({
			appId: await seedRuntimeApp("Field reports", buildQueuedReportBlueprint),
		}),
		"previous-task": async () => {
			const { appId, baseSeq } = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{ name: PREVIOUS_TASK_SEED.appName, status: "complete" },
			);
			const blueprint = toPersistableDoc(buildPreviousTaskBlueprint(appId));
			await appendSyntheticBatch({
				appId,
				expectedBaseSeq: baseSeq,
				targetDoc: blueprint,
				authority: { kind: "user", actorUserId: SEED.userId },
			});
			await materializeCaseStoreSchemas({
				appId,
				blueprint: hydratePersistedBlueprint(blueprint),
				syncedSeq: baseSeq + 1,
			});
			for (const task of [
				PREVIOUS_TASK_SEED.formsFirst,
				PREVIOUS_TASK_SEED.caseFirst,
				{
					caseType: PREVIOUS_TASK_SEED.caseFirst.caseType,
					caseName: PREVIOUS_TASK_SEED.caseFirst.otherCaseName,
				},
			])
				await caseStore.insert({
					appId,
					row: {
						case_type: task.caseType,
						case_name: task.caseName,
						status: "open",
						properties: { condition: "Before submission" },
					},
				});
			return { previousTask: { appId, routes: previousTaskRoutes(appId) } };
		},
		"previous-shared-case": () => seedPreviousSharedCase("Another note"),
		"previous-extra-visit": () => seedPreviousSharedCase("Visit note"),
		"mixed-visit-registration": () =>
			seedPreviousSharedCase("Another note", "mixed"),
		"allocated-child": () => seedAllocatedChild("shared list"),
		"allocated-child-browse": () => seedAllocatedChild("separate Browse"),
		"list-icon-action": async () => {
			const bytes = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNQDmz5DwADiwH4gz7gMgAAAABJRU5ErkJggg==",
				"base64",
			);
			const contentHash = createHash("sha256").update(bytes).digest("hex");
			const { assetId } = await createReadyAsset({
				owner: SEED.userId,
				project_id: seedProjectId,
				contentHash,
				mimeType: "image/png",
				kind: "image",
				extension: ".png",
				sizeBytes: bytes.length,
				gcsObjectKey: gcsObjectKeyFor(seedProjectId, contentHash, ".png"),
				originalFilename: "record-visit.png",
				mediaFormat: "png",
			});
			const appId = await seedRuntimeApp("Visit actions", (id) =>
				listIconVisits(id, assetId),
			);
			for (const name of ["First visit", "Second visit"])
				await caseStore.insert({
					appId,
					row: {
						case_type: "visit",
						case_name: name,
						status: "open",
						properties: { visit_state: "ready" },
					},
				});
			const groupedSource = JSON.parse(
				await readFile(
					"proof/hq-reads/entry-point-journeys/grouped-icon-source.json",
					"utf8",
				),
			) as LaneReadInput;
			const broughtIn = await readForLane(groupedSource);
			if (broughtIn.kind !== "read")
				throw new Error(
					`Could not bring in the HQ grouped case list: ${JSON.stringify(broughtIn)}`,
				);
			const grouped = broughtIn.doc;
			const groupedModule = grouped.modules[grouped.moduleOrder[0]];
			const form = grouped.formOrder[groupedModule.uuid][0];
			const state = grouped.fieldOrder[form]
				.map((id) => grouped.fields[id])
				.find(({ id }) => id === "state");
			const note = grouped.fieldOrder[form]
				.map((id) => grouped.fields[id])
				.find(({ id }) => id === "note");
			const groupedList = groupedModule.caseListConfig;
			if (!state || !note || !groupedList)
				throw new Error("The saved HQ list needs its action and both fields.");
			const [importedImage] = broughtIn.media?.files ?? [];
			if (!importedImage || importedImage.contentHash !== contentHash)
				throw new Error(
					"The retained HQ icon must match the seeded image bytes.",
				);
			const assets = new Map([
				[asMediaAssetId(importedImage.assetId), assetId],
			]);
			const edited = mutationCommitVerdict(
				hydratePersistedBlueprint(
					remapAssetRefs(toPersistableDoc(grouped), assets),
				),
				[
					{
						kind: "updateField",
						uuid: state.uuid,
						targetKind: state.kind,
						patch: { default_value: term(literal("reviewed")) },
					},
					{
						kind: "updateField",
						uuid: note.uuid,
						targetKind: note.kind,
						patch: {
							label: {
								parts: [
									{
										kind: "text",
										text: "Record the visit for the linked case",
									},
								],
							},
						},
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
			const groupedAppId = await seedRuntimeApp(grouped.appName, (id) => ({
				...edited.nextDoc,
				appId: id,
			}));

			const group = await caseStore.insert({
				appId: groupedAppId,
				row: {
					case_type: "visit",
					case_name: "Group visit",
					status: "open",
					properties: { visit_state: "ready" },
				},
			});
			for (const name of ["First visit", "Second visit"])
				await caseStore.insert({
					appId: groupedAppId,
					row: {
						case_type: "visit",
						case_name: name,
						parent_case_id: group.caseId,
						status: "open",
						properties: { visit_state: "ready" },
					},
				});
			const rejectedAppId = await seedRuntimeApp(
				"Filtered icon actions",
				(id) => listIconSearchRejection(id, assetId),
			);
			const settings = await setPreviewSearchSettings(
				{ appId: rejectedAppId, projectId: seedProjectId },
				SEED.userId,
				{ kind: "local" },
				"0",
				{ propertyMatchers: { ignoredText: [], fuzzyProperties: [] } },
			);
			if (settings.kind !== "saved")
				throw new Error("Could not confirm the list icon Search matcher.");
			for (const name of ["First visit", "Second visit"])
				await caseStore.insert({
					appId: rejectedAppId,
					row: {
						case_type: "visit",
						case_name: name,
						status: "open",
						properties: { visit_state: "ready" },
					},
				});
			return {
				listIconAction: {
					rejectedRoute: buildUrl(`/build/${rejectedAppId}`, {
						kind: "cases",
						moduleUuid: visitActionModule,
					}),
					appId,
					assetId,
					bytes: bytes.toString("base64"),
					groupedAppId,
					groupedRoute: buildUrl(`/build/${groupedAppId}`, {
						kind: "cases",
						moduleUuid: groupedModule.uuid,
					}),
					route: buildUrl(`/build/${appId}`, {
						kind: "cases",
						moduleUuid: visitActionModule,
					}),
				},
			};
		},
		"batch-deep-link": () => seedBatchDeepLink("none"),
		"batch-inline-deep-link": () => seedBatchDeepLink("inline"),
		"batch-filtered-deep-link": () => seedBatchDeepLink("filtered"),
		"deep-links": async () => {
			const { appId, baseSeq } = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{ name: DEEP_LINKS_SEED.appName, status: "complete" },
			);
			const blueprint = toPersistableDoc(buildDeepLinksBlueprint(appId));
			await appendSyntheticBatch({
				appId,
				expectedBaseSeq: baseSeq,
				targetDoc: blueprint,
				authority: { kind: "user", actorUserId: SEED.userId },
			});
			await materializeCaseStoreSchemas({
				appId,
				blueprint: hydratePersistedBlueprint(blueprint),
				syncedSeq: baseSeq + 1,
			});
			const distractor = await caseStore.insert({
				appId,
				row: {
					case_type: DEEP_LINKS_SEED.caseType,
					case_name: DEEP_LINKS_SEED.distractorName,
					status: "open",
					properties: {},
				},
			});
			const selected = await caseStore.insert({
				appId,
				row: {
					case_type: DEEP_LINKS_SEED.caseType,
					case_name: DEEP_LINKS_SEED.selectedName,
					status: "open",
					properties: {},
				},
			});
			return {
				deepLinks: {
					appId,
					route: deepLinksRoute(appId),
					selectedCaseId: selected.caseId,
					distractorCaseId: distractor.caseId,
				},
			};
		},
		"advanced-inline-search": async () => {
			const name = "Advanced household visits";
			const appId = await seedRuntimeApp(name, (appId) =>
				buildDoc(
					{
						appId,
						appName: name,
						appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
						caseTypes: [{ name: "household", properties: [] }],
						modules: [
							{
								name: "Household visits",
								caseType: "household",
								caseListConfig: {
									...caseListConfig([{ field: "case_name", header: "Name" }]),
									searchInputs: [
										simpleSearchInputDef(
											testUuid("advanced-unused-prompt"),
											"date_opened",
											"Opening date",
											"date",
											"date_opened",
										),
									],
								},
								caseSearchConfig: { formsReadSearch: true },
								forms: [
									{
										name: "Visit household",
										type: "followup",
										fields: [
											f({ kind: "text", id: "note", label: "Visit note" }),
										],
									},
								],
							},
						],
					},
					(doc) => {
						doc.modules[doc.moduleOrder[0]].heldKind = "advanced";
					},
				),
			);
			await caseStore.insert({
				appId,
				row: {
					case_type: "household",
					case_name: "Cedar household",
					status: "open",
					properties: {},
				},
			});
			return { advancedInlineSearch: { appId } };
		},
		"forms-read-search": async () => {
			const { appId, baseSeq } = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{ name: FORMS_READ_SEARCH_SEED.appName, status: "complete" },
			);
			const doc = toPersistableDoc(buildFormsReadSearchBlueprint(appId));
			await appendSyntheticBatch({
				appId,
				expectedBaseSeq: baseSeq,
				targetDoc: doc,
				authority: { kind: "user", actorUserId: SEED.userId },
			});
			await materializeCaseStoreSchemas({
				appId,
				blueprint: hydratePersistedBlueprint(doc),
				syncedSeq: baseSeq + 1,
			});
			return {
				formsReadSearch: { appId, routes: formsReadSearchRoutes(appId) },
			};
		},
		"form-refused": async () => {
			const seed = FORM_REFUSED_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildFormRefusedBlueprint,
			);
			/* The case store's own writers refuse a date property that is not a
			 * date, so the imported row is written as an import leaves it. */
			const db = await getCaseStoreDatabase();
			const now = new Date();
			const refused = await db
				.insertInto("cases")
				.values({
					app_id: appId,
					project_id: seedProjectId,
					owner_id: SEED.userId,
					case_type: seed.caseType,
					case_name: seed.refused.caseName,
					status: "open",
					opened_on: now,
					modified_on: now,
					closed_on: null,
					external_id: null,
					parent_case_id: null,
					properties: JSON.stringify({ [seed.property]: seed.refused.value }),
				})
				.returning("case_id")
				.executeTakeFirstOrThrow();
			const opens = await caseStore.insert({
				appId,
				row: {
					case_type: seed.caseType,
					case_name: seed.opens.caseName,
					status: "open",
					properties: { [seed.property]: seed.opens.value },
				},
			});
			return {
				formRefused: {
					appId,
					route: formRefusedRoute(appId),
					refusedCaseId: refused.case_id,
					opensCaseId: opens.caseId,
				},
			};
		},
		"shared-basic-menu": async () => {
			const input = JSON.parse(
				await readFile(
					"proof/hq-reads/worker-choice-journeys/shared-basic-parent-source.json",
					"utf8",
				),
			) as LaneReadInput;
			const source = await readForLane({ ...input, claims: "counts" });
			if (source.kind !== "read")
				throw new Error("The shared visit must come from its HQ source.");
			const doc = source.doc;
			const form = doc.forms[doc.formOrder[doc.moduleOrder[1]][0]];
			const field = doc.fieldOrder[form.uuid]
				.map((uuid) => doc.fields[uuid])
				.find(({ id }) => id === "status_note");
			if (field?.kind !== "text")
				throw new Error("The visit form is missing its note question.");
			const label = "Record the visit for the linked case";
			const appId = await seedRuntimeApp(doc.appName, (id) => ({
				...doc,
				appId: id,
			}));
			await commitGuardedBatch({
				appId,
				actorUserId: SEED.userId,
				expectedProjectId: seedProjectId,
				kind: "autosave",
				batchId: randomUUID(),
				mutations: admitMutationBatch([
					{
						kind: "updateField",
						uuid: field.uuid,
						targetKind: "text",
						patch: { label: proseText(label) },
					},
				]),
			});
			for (const [parent, child] of [
				["Cedar", "Juniper"],
				["Maple", "Willow"],
			]) {
				const saved = await caseStore.insert({
					appId,
					row: {
						case_type: "household",
						case_name: parent,
						status: "open",
						properties: {},
					},
				});
				await caseStore.insert({
					appId,
					row: {
						case_type: "member",
						case_name: child,
						status: "open",
						properties: {},
						parent_case_id: saved.caseId,
					},
				});
			}
			const route = doc.modules[doc.moduleOrder[3]];
			return {
				appId,
				route: route.name,
				form: form.name,
				label,
				moduleUuid: route.uuid,
				formUuid: form.uuid,
			};
		},
		"shared-form-entries": async () => {
			const appId = await seedRuntimeApp(
				"Shared visits",
				sharedVisitsBlueprint,
			);
			const people = ["Ada", "Bea", "Chen"] as const;
			for (const name of people) {
				await caseStore.insert({
					appId,
					row: {
						case_type: "person",
						case_name: name,
						status: "open",
						properties: {},
					},
				});
			}
			const doc = sharedVisitsBlueprint(appId);
			const entry = Object.values(doc.forms).find(
				(form) => form.name === "Follow a referral",
			);
			if (!entry?.shadowOf)
				throw new Error("The referral must open the shared visit.");
			return {
				appId,
				people,
				entryUuid: entry.uuid,
				parentUuid: entry.shadowOf.form,
			};
		},
		"received-case-identities": async () => {
			const source = JSON.parse(
				await readFile(
					"proof/hq-reads/worker-choice-journeys/datetime-shaped-case-identities-family.json",
					"utf8",
				),
			) as LaneReadInput;
			const imported = await readForLane(source);
			if (imported.kind !== "read")
				throw new Error("Could not read the retained HQ clock IDs.");
			const seed = imported.doc;
			const caseTypes = seed.caseTypes;
			if (!caseTypes?.some((type) => type.name === "family"))
				throw new Error(
					"The retained clock form does not create family cases.",
				);
			const originalMenu = seed.modules[seed.moduleOrder[0]];
			const registration = seed.forms[seed.formOrder[originalMenu.uuid][0]];
			const appId = await seedRuntimeApp("Clock ID journeys", (appId) => {
				const visit = buildDoc({
					appId,
					caseTypes: [
						{
							name: "family",
							properties: [{ name: "followed_note", label: "Follow-up note" }],
						},
					],
					modules: [
						{
							name: "Clock families",
							caseType: "family",
							caseListConfig: caseListConfig([
								{ field: "case_name", header: "Name" },
							]),
							forms: [
								{
									type: "followup",
									name: "Clock follow-up",
									fields: [
										f({
											kind: "text",
											id: "followed_note",
											label: "Follow-up note",
											caseWrite: {
												caseType: "family",
												property: "followed_note",
											},
										}),
									],
								},
							],
						},
					],
				});
				const property = visit.caseTypes?.[0].properties;
				if (!property)
					throw new Error("The follow-up fixture needs its case property.");
				return {
					...seed,
					appId,
					caseTypes: caseTypes.map((type) =>
						type.name === "family"
							? { ...type, properties: [...type.properties, ...property] }
							: type,
					),
					moduleOrder: [...seed.moduleOrder, ...visit.moduleOrder],
					modules: { ...seed.modules, ...visit.modules },
					forms: { ...seed.forms, ...visit.forms },
					formOrder: { ...seed.formOrder, ...visit.formOrder },
					fields: { ...seed.fields, ...visit.fields },
					fieldParent: { ...seed.fieldParent, ...visit.fieldParent },
					fieldOrder: { ...seed.fieldOrder, ...visit.fieldOrder },
				};
			});
			return {
				appId,
				registrationRoute: buildUrl(
					`/build/${appId}`,
					{
						kind: "form",
						moduleUuid: originalMenu.uuid,
						formUuid: registration.uuid,
					},
					seed,
				),
			};
		},
		"independent-form-choices": async () => {
			const appId = await seedRuntimeApp(
				"Visit two people",
				independentChoicesBlueprint,
			);
			const people = [
				"Ada",
				"Bea",
				"Chen",
				"Dara",
				"Standalone list only",
			] as const;
			for (const [position, name] of people.entries()) {
				await caseStore.insert({
					appId,
					row: {
						case_id: `${appId}-person-${position + 1}`,
						case_type: "person",
						case_name: name,
						status: "open",
						properties: {},
					},
				});
			}
			return { appId, people };
		},
		"menu-held-case": async () => {
			const seed = MENU_HELD_CASE_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildMenuHeldCaseBlueprint,
			);
			/* As the refused preload's: the imported row is written as an import
			 * leaves it, since the case store's own writers refuse a date
			 * property that is not a date. */
			const db = await getCaseStoreDatabase();
			const now = new Date();
			const ada = await db
				.insertInto("cases")
				.values({
					app_id: appId,
					project_id: seedProjectId,
					owner_id: SEED.userId,
					case_type: seed.caseType,
					case_name: seed.refused.caseName,
					status: "open",
					opened_on: now,
					modified_on: now,
					closed_on: null,
					external_id: null,
					parent_case_id: null,
					properties: JSON.stringify({ [seed.property]: seed.refused.value }),
				})
				.returning("case_id")
				.executeTakeFirstOrThrow();
			await caseStore.insert({
				appId,
				row: {
					case_type: seed.pregnancies.caseType,
					case_name: seed.pregnancies.caseName,
					status: "open",
					parent_case_id: ada.case_id,
					properties: {},
				},
			});
			const bea = await caseStore.insert({
				appId,
				row: {
					case_type: seed.caseType,
					case_name: seed.opens.caseName,
					status: "open",
					properties: { [seed.property]: seed.opens.value },
				},
			});
			// The other patient's pregnancy can only enter this worker's
			// restore through the Search result's claim.
			const otherWorker = await withProjectContext(
				seedProjectId,
				SEED.userId,
				SEED.viewerUserId,
			);
			await otherWorker.insert({
				appId,
				row: {
					case_type: seed.pregnancies.caseType,
					case_name: seed.pregnancySearch.otherCaseName,
					status: "open",
					parent_case_id: bea.caseId,
					properties: {},
				},
			});
			return { menuHeldCase: { appId, route: menuHeldCaseRoute(appId) } };
		},
		"here-column": async () => {
			const seed = HERE_COLUMN_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildHereColumnBlueprint,
			);
			await caseStore.insert({
				appId,
				row: {
					case_type: seed.caseType,
					case_name: seed.caseName,
					status: "open",
					properties: {},
				},
			});
			return { hereColumn: { appId, route: hereColumnRoute(appId) } };
		},
		"mixed-column": async () => {
			const seed = MIXED_COLUMN_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildMixedColumnBlueprint,
			);
			const otherCases = await withProjectContext(
				seedProjectId,
				SEED.userId,
				SEED.viewerUserId,
			);
			for (const patient of seed.patients) {
				const store = "anotherWorker" in patient ? otherCases : caseStore;
				await store.insert({
					appId,
					row: {
						case_type: seed.caseType,
						case_name: patient.name,
						status: "open",
						properties: { booking: patient.booking },
					},
				});
			}
			return { appId };
		},
		"pinned-search": async () => {
			const seed = PINNED_SEARCH_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildPinnedSearchBlueprint,
			);
			// One case on the second page, in the list's default name order.
			for (let index = 1; index <= 51; index++)
				await caseStore.insert({
					appId,
					row: {
						case_type: seed.caseType,
						case_name: `Patient ${String(index).padStart(2, "0")}`,
						status: "open",
						properties: {},
					},
				});
			return { appId };
		},
		"sort-by": async () => {
			const seed = SORT_BY_SEED;
			const appId = await seedRuntimeApp(seed.appName, buildSortByBlueprint);
			for (const patient of seed.patients)
				await caseStore.insert({
					appId,
					row: {
						case_type: seed.caseType,
						case_name: patient.name,
						status: "open",
						properties: {
							village: patient.village,
							feeling_sick: patient.feelingSick,
						},
					},
				});
			return { sortBy: { appId, route: sortByRoute(appId) } };
		},
		"android-device-lookup": async () => {
			const seed = ANDROID_DEVICE_LOOKUP;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildAndroidDeviceLookupBlueprint,
			);
			for (let i = 0; i < 50; i += 1)
				await caseStore.insert({
					appId,
					row: {
						case_type: seed.caseType,
						case_name: `Visit ${String(i + 1).padStart(2, "0")}`,
						status: "open",
						properties: {},
					},
				});
			const { caseId } = await caseStore.insert({
				appId,
				row: {
					case_type: seed.caseType,
					case_name: seed.reachedName,
					status: "open",
					properties: {},
				},
			});
			// HQ gives a navigation label a suite audio slot when the carrier has
			// an ordinary recording. The installed Preview plays its locale's URL.
			const bytes = amrNb();
			const contentHash = createHash("sha256").update(bytes).digest("hex");
			const { assetId: sharedRecording } = await createReadyAsset({
				owner: SEED.userId,
				project_id: seedProjectId,
				contentHash,
				mimeType: "audio/amr",
				kind: "audio",
				extension: ".amr",
				sizeBytes: bytes.length,
				gcsObjectKey: gcsObjectKeyFor(seedProjectId, contentHash, ".amr"),
				originalFilename: "visits.amr",
				mediaFormat: "amr",
			});
			const automaticAppId = await seedRuntimeApp(
				`${seed.appName} Automatic`,
				(id) => buildAndroidDeviceLookupBlueprint(id, true, sharedRecording),
			);
			const workerCases = await withProjectContext(
				seedProjectId,
				SEED.userId,
				seed.worker.uuid,
			);
			await workerCases.insert({
				appId: automaticAppId,
				row: {
					case_type: seed.caseType,
					case_name: seed.reachedName,
					status: "open",
					properties: {},
				},
			});
			await workerCases.insert({
				appId: automaticAppId,
				row: {
					case_type: seed.caseType,
					case_name: "Unmatched visit",
					status: "open",
					properties: {},
				},
			});
			await caseStore.insert({
				appId: automaticAppId,
				row: {
					case_type: seed.caseType,
					case_name: "Outside this worker’s restore",
					status: "open",
					properties: {},
				},
			});
			return { androidDeviceLookup: { appId, caseId, automaticAppId } };
		},
		"preview-android-media": async () => {
			/* One ready AMR row in the seed's Project, written by the production
			 * writer with the variant its bytes are; Preview never asks for the
			 * bytes of a file only Android plays, so the seed stores none. */
			const bytes = amrNb();
			const contentHash = createHash("sha256").update(bytes).digest("hex");
			const { assetId } = await createReadyAsset({
				owner: SEED.userId,
				project_id: seedProjectId,
				contentHash,
				mimeType: "audio/amr",
				kind: "audio",
				extension: ".amr",
				sizeBytes: bytes.length,
				gcsObjectKey: gcsObjectKeyFor(seedProjectId, contentHash, ".amr"),
				originalFilename: PREVIEW_ANDROID_MEDIA_SEED.filename,
				mediaFormat: "amr",
			});
			const appId = await seedRuntimeApp(
				PREVIEW_ANDROID_MEDIA_SEED.appName,
				(id) => buildPreviewAndroidMediaBlueprint(id, assetId),
			);
			return {
				previewAndroidMedia: {
					appId,
					assetId,
					route: previewAndroidMediaRoute(appId),
				},
			};
		},
		"search-claim": async () => {
			const seed = SEARCH_CLAIM_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildSearchClaimBlueprint,
			);
			/* Owned by the persona who does not search: only the search's claim
			 * can bring it onto the searcher's device. */
			const ownerStore = await withProjectContext(
				seedProjectId,
				SEED.userId,
				seed.owner.uuid,
			);
			const match = await ownerStore.insert({
				appId,
				row: {
					case_type: seed.caseType,
					case_name: seed.match.caseName,
					status: "open",
					properties: { last_note: seed.match.lastNote },
				},
			});
			return {
				searchClaim: {
					appId,
					route: `/build/${appId}`,
					caseId: match.caseId,
				},
			};
		},
		"search-order": async () => {
			const seed = SEARCH_ORDER_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildSearchOrderBlueprint,
			);
			// Another worker owns these records. Only Search can show them.
			const other = await withProjectContext(
				seedProjectId,
				SEED.userId,
				randomUUID(),
			);
			for (const patient of seed.patients)
				await other.insert({
					appId,
					row: {
						case_type: seed.caseType,
						case_name: patient.name,
						status: "open",
						properties: { clinic: patient.clinic },
					},
				});
			return { searchOrder: { route: `/build/${appId}` } };
		},
		"search-results": async () => {
			const seed = SEARCH_RESULTS_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildSearchResultsBlueprint,
			);
			// The seeded member's own record, so it stays on their device after
			// a reload drops the search.
			const match = await caseStore.insert({
				appId,
				row: {
					case_type: seed.caseType,
					case_name: seed.match.caseName,
					status: "open",
					properties: { note: seed.match.note },
				},
			});
			await caseStore.insert({
				appId,
				row: {
					case_type: seed.caseType,
					case_name: seed.missing.caseName,
					status: "open",
					properties: {},
				},
			});
			return {
				searchResults: {
					appId,
					route: `/build/${appId}`,
					caseId: match.caseId,
				},
			};
		},
		"search-standing": async () => {
			const seed = SEARCH_STANDING_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildSearchStandingBlueprint,
			);
			for (const patient of [seed.searched, seed.other])
				await caseStore.insert({
					appId,
					row: {
						case_type: seed.caseType,
						case_name: patient.caseName,
						status: "open",
						properties: {},
					},
				});
			return { searchStanding: { appId, route: `/build/${appId}` } };
		},
		"search-start-refused": async () => {
			const seed = SEARCH_START_REFUSED_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildSearchStartRefusedBlueprint,
			);
			// The seeded member's own record, so the deep link offers it.
			const patient = await caseStore.insert({
				appId,
				row: {
					case_type: seed.caseType,
					case_name: seed.patient.caseName,
					status: "open",
					properties: {},
				},
			});
			return {
				searchStartRefused: {
					appId,
					route: searchStartRefusedRoute(appId),
					caseId: patient.caseId,
				},
			};
		},
		"android-deep-link-visit": async () => {
			const seed = ANDROID_DEEP_LINK_VISIT_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildAndroidDeepLinkVisitBlueprint,
			);
			const patient = await caseStore.insert({
				appId,
				row: {
					case_type: seed.caseType,
					case_name: seed.patient.caseName,
					status: "open",
					properties: {},
				},
			});
			return {
				androidDeepLinkVisit: {
					appId,
					route: searchStartRefusedRoute(appId),
					caseId: patient.caseId,
				},
			};
		},
		"search-choices-refused": async () => {
			const seed = SEARCH_CHOICES_REFUSED_SEED;
			/* The Project table the Region field reads its choices from, with
			 * no rows, written through the real service before the app that
			 * reads it. */
			const table = await createLookupTable(
				{ projectId: seedProjectId, actorId: SEED.userId, role: "owner" },
				{
					name: seed.table.name,
					tag: seed.table.tag,
					columns: [
						{ wireName: "code", label: "Code", dataType: "text" },
						{ wireName: "name", label: "Name", dataType: "text" },
					],
				},
			);
			const [value, label] = table.columns;
			if (value === undefined || label === undefined)
				throw new Error("e2e/seed.ts: the regions table seeded no columns");
			/* The districts Home visits' District field reads its choices
			 * from, with rows, none of them the field's starting district. */
			const lookupScope = {
				projectId: seedProjectId,
				actorId: SEED.userId,
				role: "owner" as const,
			};
			const districts = await createLookupTable(lookupScope, {
				name: seed.visits.table.name,
				tag: seed.visits.table.tag,
				columns: [
					{ wireName: "code", label: "Code", dataType: "text" },
					{ wireName: "name", label: "Name", dataType: "text" },
				],
			});
			const [districtValue, districtLabel] = districts.columns;
			if (districtValue === undefined || districtLabel === undefined)
				throw new Error("e2e/seed.ts: the districts table seeded no columns");
			let districtsRevision = districts.tableRevision;
			for (const [index, row] of seed.visits.table.rows.entries()) {
				const receipt = await createLookupRow(lookupScope, {
					tableId: districts.id,
					expectedTableRevision: districtsRevision,
					toIndex: index,
					values: {
						[districtValue.id]: row.code,
						[districtLabel.id]: row.name,
					},
				});
				districtsRevision = receipt.tableRevision;
			}
			const appId = await seedRuntimeApp(seed.appName, (id) =>
				buildSearchChoicesRefusedBlueprint(
					id,
					{
						tableId: table.id,
						valueColumnId: value.id,
						labelColumnId: label.id,
					},
					{
						tableId: districts.id,
						valueColumnId: districtValue.id,
						labelColumnId: districtLabel.id,
					},
				),
			);
			// A patient the default search would find, were it to run.
			await caseStore.insert({
				appId,
				row: {
					case_type: seed.caseType,
					case_name: seed.patient.caseName,
					status: "open",
					properties: {},
				},
			});
			return {
				searchChoicesRefused: { appId, route: `/build/${appId}` },
			};
		},
		"search-choice": async () => {
			const seed = SEARCH_CHOICE_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildSearchChoiceBlueprint,
			);
			for (const site of seed.sites)
				await caseStore.insert({
					appId,
					row: {
						case_type: seed.caseType,
						case_name: site.caseName,
						status: "open",
						properties: { home: site.home },
					},
				});
			return {
				searchChoice: { appId, route: searchChoiceRoute(appId) },
			};
		},
		"register-from-list": async () => {
			const seed = REGISTER_FROM_LIST_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildRegisterFromListBlueprint,
			);
			await caseStore.insert({
				appId,
				row: {
					case_type: seed.caseType,
					case_name: seed.existing,
					status: "open",
					properties: {},
				},
			});
			return {
				registerFromList: { appId, route: registerFromListRoute(appId) },
			};
		},
		"search-value-list": async () => {
			const seed = SEARCH_VALUE_LIST_SEED;
			const appId = await seedRuntimeApp(
				seed.appName,
				buildSearchValueListBlueprint,
			);
			for (const client of seed.clients)
				await caseStore.insert({
					appId,
					row: {
						case_type: seed.caseType,
						case_name: client.caseName,
						status: "open",
						properties: { region: client.region, age: client.age },
					},
				});
			return {
				searchValueList: { appId, route: searchValueListRoute(appId) },
			};
		},
		localization: async () => {
			const { appId, baseSeq } = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{
					name: LOCALIZATION_SEED.appName,
					status: "complete",
				},
			);
			await appendSyntheticBatch({
				appId,
				expectedBaseSeq: baseSeq,
				targetDoc: toPersistableDoc(buildLocalizationBlueprint(appId)),
				authority: { kind: "user", actorUserId: SEED.userId },
			});
			return { localizationAppId: appId };
		},
		"visit-report": async () => ({
			appId: await seedRuntimeApp(visitReport.appName, buildVisitReport),
		}),
		sections: async () => {
			const { appId: formSectionsAppId, baseSeq: formSectionsGenesisSeq } =
				await createExplicitBlankApp(SEED.userId, seedProjectId, randomUUID(), {
					name: FORM_SECTIONS_SEED.appName,
					status: "complete",
				});
			const formSectionsDoc = toPersistableDoc(
				buildFormSectionsBlueprint(formSectionsAppId),
			);
			await appendSyntheticBatch({
				appId: formSectionsAppId,
				expectedBaseSeq: formSectionsGenesisSeq,
				targetDoc: formSectionsDoc,
				authority: { kind: "user", actorUserId: SEED.userId },
			});
			const formSections = {
				appId: formSectionsAppId,
				route: formSectionsRoute(formSectionsAppId),
			};

			return { formSections };
		},
		threads: async () => {
			const { appId: threadsAppId, baseSeq: threadsGenesisSeq } =
				await createExplicitBlankApp(SEED.userId, seedProjectId, randomUUID(), {
					name: SEED.threadsAppName,
					status: "complete",
				});
			await appendSyntheticBatch({
				appId: threadsAppId,
				expectedBaseSeq: threadsGenesisSeq,
				authority: { kind: "user", actorUserId: SEED.userId },
				targetDoc: toPersistableDoc(
					buildDoc({
						appId: threadsAppId,
						appName: SEED.threadsAppName,
						modules: [
							{
								uuid: "0f000000-0000-4000-8000-000000000001",
								name: "Visits",
								forms: [
									{
										uuid: "0f000000-0000-4000-8000-000000000002",
										name: "Log visit",
										type: "survey",
										fields: [
											f({
												uuid: "0f000000-0000-4000-8000-000000000003",
												kind: "text",
												id: "visit_notes",
												label: proseText("Visit notes"),
											}),
										],
									},
								],
							},
						],
					}),
				),
			});
			const olderThreadId = randomUUID();
			await seedSettledThread({
				appId: threadsAppId,
				threadId: olderThreadId,
				prefix: "smoke-older",
				firstUserText: SEED.olderThreadUserText,
				finalAssistantText: SEED.olderThreadAssistantText,
				threadType: "edit",
				projectId: seedProjectId,
			});
			const threadId = randomUUID();
			await seedSettledThread({
				appId: threadsAppId,
				threadId,
				prefix: "smoke-current",
				firstUserText: SEED.threadUserText,
				finalAssistantText: SEED.threadAssistantText,
				threadType: "build",
				projectId: seedProjectId,
			});
			/* Stable ordering even when both writes land in the same millisecond. */
			await pool.query(
				`UPDATE threads SET updated_at = CASE
			WHEN thread_id = $1 THEN $3
			WHEN thread_id = $2 THEN $4
			ELSE updated_at
		END
		WHERE thread_id = ANY($5)`,
				[
					olderThreadId,
					threadId,
					new Date(Date.now() - 60_000).toISOString(),
					new Date().toISOString(),
					[olderThreadId, threadId],
				],
			);

			return { threadsAppId, olderThreadId };
		},
		scroll: async () => {
			const { appId: scrollAppId, baseSeq: scrollGenesisSeq } =
				await createExplicitBlankApp(SEED.userId, seedProjectId, randomUUID(), {
					name: SEED.scrollAppName,
					status: "complete",
				});
			await appendSyntheticBatch({
				appId: scrollAppId,
				expectedBaseSeq: scrollGenesisSeq,
				authority: { kind: "user", actorUserId: SEED.userId },
				targetDoc: toPersistableDoc(
					buildDoc({
						appId: scrollAppId,
						appName: SEED.scrollAppName,
						modules: [
							{
								uuid: "0f000000-0000-4000-8000-000000000011",
								name: "Referrals",
								forms: [
									{
										uuid: "0f000000-0000-4000-8000-000000000012",
										name: "Log referral",
										type: "survey",
										fields: [
											f({
												uuid: "0f000000-0000-4000-8000-000000000013",
												kind: "text",
												id: "referral_notes",
												label: proseText("Referral notes"),
											}),
										],
									},
								],
							},
						],
					}),
				),
			});
			const scrollThreadId = randomUUID();
			await seedSettledThread({
				appId: scrollAppId,
				threadId: scrollThreadId,
				prefix: "smoke-scroll",
				firstUserText: SEED.scrollThreadUserText,
				finalAssistantText: SEED.scrollThreadAssistantText,
				threadType: "edit",
				projectId: seedProjectId,
			});
			const scrollQuestionThreadId = randomUUID();
			let scrollQuestionRoundId: string;
			{
				const { streamId, runId, claimed } = await seedTallThreadTurn({
					appId: scrollAppId,
					threadId: scrollQuestionThreadId,
					prefix: "smoke-scroll-q",
					firstUserText: SEED.scrollQuestionThreadUserText,
					threadType: "edit",
					projectId: seedProjectId,
				});
				const round = await commitThreadInputPause({
					target: { kind: "app", appId: scrollAppId },
					holderTarget: { kind: "app", appId: scrollAppId },
					runId,
					holderNonce: claimed.holderNonce,
					mode: "edit",
					actorUserId: SEED.userId,
					threadId: scrollQuestionThreadId,
					streamId,
					expectedProjectId: seedProjectId,
					pause: {
						kind: "questions",
						origin: "smoke-scroll-question-round",
						toolCallIds: ["smoke-scroll-q-ask-1"],
					},
					responseMessage: {
						id: "smoke-scroll-q-assistant-final",
						role: "assistant",
						parts: [
							{ type: "step-start" },
							{
								type: "text",
								text: "Smoke: two quick questions before I make the change.",
							},
							{
								type: "tool-askQuestions",
								toolCallId: "smoke-scroll-q-ask-1",
								state: "input-available",
								input: {
									header: SEED.scrollQuestionHeader,
									questions: [
										{
											question: SEED.scrollQuestionOneText,
											options: [
												{ label: "Community health workers" },
												{ label: "Facility staff" },
											],
										},
										{
											question: SEED.scrollQuestionTwoText,
											options: [
												{ label: SEED.scrollQuestionFinalOption },
												{ label: "After thirty days" },
											],
										},
									],
								},
							},
						],
					} as UIMessage,
				});
				scrollQuestionRoundId = round.id;
				const paused = await loadThread(
					{ kind: "app", appId: scrollAppId },
					scrollQuestionThreadId,
					SEED.userId,
				);
				if (
					!paused?.run_paused ||
					paused.holder_nonce !== claimed.holderNonce ||
					paused.input_round?.id !== round.id
				)
					throw new Error(
						"e2e/seed.ts: question round did not retain its paused holder",
					);
				await assertTallThreadStored(scrollAppId, scrollQuestionThreadId);
			}
			/* Stable ordering even when both writes land in the same millisecond. */
			await pool.query(
				`UPDATE threads SET updated_at = CASE
			WHEN thread_id = $1 THEN $3
			WHEN thread_id = $2 THEN $4
			ELSE updated_at
		END
		WHERE thread_id = ANY($5)`,
				[
					scrollQuestionThreadId,
					scrollThreadId,
					new Date(Date.now() - 60_000).toISOString(),
					new Date().toISOString(),
					[scrollQuestionThreadId, scrollThreadId],
				],
			);

			return { scrollAppId, scrollQuestionThreadId, scrollQuestionRoundId };
		},
		design: async () => {
			const designBuildRunId = randomUUID();
			const designBuildHolderNonce = randomUUID();
			const designBuildReceipt = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				designBuildRunId,
				{
					name: SEED.designBuildAppName,
					status: "generating",
					runHolderNonce: designBuildHolderNonce,
				},
			);
			const designBuildActivation = {
				eventVersion: 1 as const,
				designSessionId: randomUUID(),
				appId: designBuildReceipt.appId,
				projectId: seedProjectId,
				role: "owner",
				canEdit: true,
				seq: 1 as const,
				batchId: randomUUID(),
				changeSetId: randomUUID(),
				snapshotDigest: designBuildReceipt.snapshotDigest,
				blueprint: designBuildReceipt.blueprint,
				starter: null,
			};

			const continuationDesignId = randomUUID();
			const continuationMessages = [
				{
					id: "saved-design-request",
					role: "user",
					parts: [
						{
							type: "text",
							text: "Keep farmer correction under Farmer search.",
						},
					],
				},
				{
					id: "saved-design-stop",
					role: "assistant",
					parts: [
						{
							type: "text",
							text: "The design needs another turn to finish. Your decisions and pending corrections are saved. Send a message to continue.",
						},
					],
				},
			];
			await pool.query(
				`INSERT INTO design_sessions (id,mode,project_id,owner_user_id,proposed_app_id,state,last_error_type) VALUES ($1,'build',$2,$3,$4,'active','design-step-budget')`,
				[continuationDesignId, seedProjectId, SEED.userId, randomUUID()],
			);
			const now = new Date().toISOString();
			await withAppTx(async (tx) => {
				const threadId = randomUUID();
				await tx
					.insertInto("threads")
					.values({
						thread_id: threadId,
						app_id: null,
						design_session_id: continuationDesignId,
						created_at: now,
						updated_at: now,
						thread_type: "build",
						summary: "Farmer correction design",
						run_id: randomUUID(),
						active_stream_id: null,
					})
					.execute();
				await writeThreadTranscript(tx, threadId, continuationMessages);
			});
			return { designBuildActivation, continuationDesignId };
		},
		delete: async () => {
			const { openAppId } = await seedOpen();
			const { appId: deleteAppId } = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{ name: SEED.deleteAppName, status: "complete" },
			);
			return { deleteAppId, openAppId };
		},
		move: async () => {
			const { openAppId } = await seedOpen();
			const moveDestinationProjectId = await seedMoveDestinationProject();
			const { appId: moveAppId } = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{ name: SEED.moveAppName, status: "complete" },
			);
			return { openAppId, moveDestinationProjectId, moveAppId };
		},
		"kept-baseline": async () => {
			/* Each app published to its own project space, with the `push`
			 * baseline a publish's read-back stores: a preflight that passed,
			 * then the app mapping recorded with the baseline in one write. */
			const seedPublished = async (
				variant: { readonly appName: string; readonly domain: string },
				value: "yes" | "no",
			) => {
				const appId = await seedRuntimeApp(variant.appName, (id) =>
					buildKeptBaselineBlueprint(id, variant.appName),
				);
				const scope = {
					appId,
					projectId: seedProjectId,
					role: "owner",
					actorUserId: SEED.userId,
				};
				const target = {
					server: "production" as const,
					domain: variant.domain,
				};
				const at = KEPT_BASELINE_SEED.observedAt;
				await foldDeploymentAttempt(
					scope,
					target,
					"preflight",
					{ status: "succeeded", at },
					{ ensure: true, expectedEndings: 0 },
				);
				const remoteAppId = `hq-${randomUUID().replaceAll("-", "")}`;
				await recordRemoteResource(scope, target, {
					expectedEndings: 0,
					kind: "app",
					novaResourceId: appId,
					remoteId: remoteAppId,
					ownership: "nova-created",
					pushedRevision: 1,
					uploadedAt: at,
					remoteRevision: null,
					baseline: keptBaselineWrite(remoteAppId, value),
				});
				for (const caseName of [
					KEPT_BASELINE_SEED.match,
					KEPT_BASELINE_SEED.other,
				])
					await caseStore.insert({
						appId,
						row: {
							case_type: KEPT_BASELINE_SEED.caseType,
							case_name: caseName,
							status: "open",
							properties: {},
						},
					});
				return { appId, routes: keptBaselineRoutes(appId) };
			};
			return {
				keptBaseline: {
					kept: await seedPublished(KEPT_BASELINE_SEED.kept, "yes"),
					twin: await seedPublished(KEPT_BASELINE_SEED.twin, "no"),
				},
			};
		},
		"app-notices": async () => {
			const { appId } = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{ name: APP_NOTICES_SEED.appName, status: "complete" },
			);
			/* No serving code writes these rows (only a migration does, as the
			 * migration role), so the fixture writes them as raw statements. */
			await pool.query(
				`INSERT INTO app_migration_notices (app_id, cutover, entries)
				 VALUES ($1, $2, $3::jsonb)`,
				[
					appId,
					APP_NOTICES_SEED.cutover,
					JSON.stringify(appNoticesEntries(randomUUID())),
				],
			);
			await pool.query(
				`INSERT INTO app_migration_notice_key_readers
					(cutover, user_id, server, domain, first_used_at, last_used_at)
				 VALUES ($1, $2, 'production', $3, $4, $5)`,
				[
					APP_NOTICES_SEED.cutover,
					SEED.userId,
					APP_NOTICES_SEED.domain,
					APP_NOTICES_SEED.firstUsedAt,
					APP_NOTICES_SEED.lastUsedAt,
				],
			);
			return { appNotices: { appId, route: `/build/${appId}` } };
		},
		"member-role": async () => {
			const receipt = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{ name: "Role refresh", status: "complete" },
			);
			const db = await getAuthDb();
			await db
				.updateTable("auth_member")
				.set({ role: "editor" })
				.where("userId", "=", SEED.viewerUserId)
				.where("organizationId", "=", seedProjectId)
				.executeTakeFirstOrThrow();
			const moduleUuid = receipt.blueprint.moduleOrder[0];
			if (!moduleUuid) throw new Error("Role fixture has no module");
			return {
				appId: receipt.appId,
				moduleUuid,
				userB: { id: SEED.viewerUserId },
			};
		},

		"react-profile": async () => {
			return { reactProfile: await seedReactProfile() };
		},
		"identity-moves": async () => {
			return { identityMoves: await seedIdentityMoves() };
		},
		"managed-data": async () => {
			/* An app brought in from CommCare HQ, in the order its birth writes
			 * one: the app row, then the copy of the lookup table it reads,
			 * then its document, then the copy of its places, proved against
			 * the levels that document holds. */
			const seed = MANAGED_DATA_SEED;
			const at = new Date(seed.broughtInAt);
			const origin = { server: seed.server, domain: seed.domain };
			const { appId, baseSeq } = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{ name: seed.appName, status: "complete" },
			);
			const hqTable = managedHqTable();
			const hqRows = managedHqRows();
			const binding = {
				tag: seed.table.tag,
				tableId: lookupTableIdSchema.parse(uuidV7()),
				columns: Object.fromEntries(
					seed.table.fields.map((field) => [
						field,
						lookupColumnIdSchema.parse(uuidV7()),
					]),
				),
			};
			await withAppTx(async (tx) =>
				createManagedLookupTablesInTransaction(
					tx,
					await authorizeLookupWriteInTransaction(
						tx,
						{ projectId: seedProjectId, actorId: SEED.userId },
						"edit",
					),
					[
						{
							binding,
							name: seed.table.name,
							content: managedLookupContentOf(hqTable, hqRows),
							origin: {
								...origin,
								remoteId: hqTable.id,
								canonical: { ...canonicalLookupTable(hqTable, hqRows) },
							},
						},
					],
					at,
				),
			);
			const doc = buildManagedDataBlueprint(appId, binding);
			await appendSyntheticBatch({
				appId,
				expectedBaseSeq: baseSeq,
				targetDoc: toPersistableDoc(doc),
				authority: { kind: "user", actorUserId: SEED.userId },
			});
			const plan = planManagedPlaces({
				hqPlaces: managedHqPlaces(),
				levels: managedDataLevels(),
				properties: [],
				mode: "birth",
			});
			if (plan.findings.length > 0) {
				throw new Error(
					`The managed places fixture holds a place Nova can't hold: ${plan.findings[0]?.code}`,
				);
			}
			await withAppTx(async (tx) => {
				await writeManagedPlacesInTransaction(tx, {
					appId,
					actorUserId: SEED.userId,
					origin,
					plan,
					at,
				});
				const loaded = await loadAppInTransaction(tx, appId);
				if (loaded === null)
					throw new Error("The managed data fixture's app is missing.");
				const saved = hydratePersistedBlueprint(loaded.blueprint);
				await applyOrganizationCommitIntegrity(tx, {
					appId,
					previousDoc: saved,
					candidateDoc: saved,
				});
			});
			/* The owner is connected on the copies' server; nothing in the
			 * journey sends the key, so the row holds no key Nova could use.
			 * The second member is an editor with no connection. */
			const appDb = await getAppDb();
			await appDb
				.insertInto("user_settings")
				.values({
					user_id: SEED.userId,
					commcare_username: seed.username,
					commcare_api_key: "smoke-fixture-no-key",
					commcare_server: seed.server,
					approved_domains: JSON.stringify([
						{ name: seed.domain, displayName: seed.domain },
					]),
					updated_at: new Date(),
				})
				.execute();
			const authDb = await getAuthDb();
			await authDb
				.updateTable("auth_member")
				.set({ role: "editor" })
				.where("userId", "=", SEED.viewerUserId)
				.where("organizationId", "=", seedProjectId)
				.executeTakeFirstOrThrow();
			/* A second app of the Project that does not read the table yet. */
			const reader = await createExplicitBlankApp(
				SEED.userId,
				seedProjectId,
				randomUUID(),
				{ name: seed.readerApp.name, status: "complete" },
			);
			await appendSyntheticBatch({
				appId: reader.appId,
				expectedBaseSeq: reader.baseSeq,
				targetDoc: toPersistableDoc(
					buildManagedDataReaderBlueprint(reader.appId),
				),
				authority: { kind: "user", actorUserId: SEED.userId },
			});
			return {
				managedData: {
					appId,
					tableId: binding.tableId,
					readerAppId: reader.appId,
					routes: managedDataRoutes(appId, binding.tableId, reader.appId),
				},
			};
		},
		"bring-in": async () => {
			const projectA = await (await getAuthDb())
				.selectFrom("auth_organization")
				.select(["id", "name"])
				.where("id", "=", seedProjectId)
				.executeTakeFirstOrThrow();
			return {
				bringIn: await seedBringIn({
					adapter: ctx.adapter,
					secret,
					baseUrl,
					owner: { id: SEED.userId, name: SEED.userName },
					projectA,
					editorId: SEED.viewerUserId,
				}),
			};
		},
		"connect-learn": async () => {
			const appId = await seedRuntimeApp(
				CONNECT_LEARN_SEED.appName,
				connectSectionForm,
			);
			return { connectLearn: { appId } };
		},
	};
	return { common, builders };
}
export type SmokeBuilders = Awaited<ReturnType<typeof createSmokeBuilders>>;
export type SmokeCommon = SmokeBuilders["common"];
export type SmokeProfile = keyof SmokeBuilders["builders"];
export type SmokeProfileData = {
	[K in SmokeProfile]: Awaited<ReturnType<SmokeBuilders["builders"][K]>>;
};
