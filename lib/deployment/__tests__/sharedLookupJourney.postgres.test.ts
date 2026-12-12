import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import AdmZip from "adm-zip";
import type { MockAgent } from "undici";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	readHttpRequestBody,
	withHttpPeer,
} from "@/__tests__/helpers/httpPeer";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { withProjectContext } from "@/lib/case-store";
import { decrypt } from "@/lib/commcare/encryption";
import { COMMCARE_SERVERS } from "@/lib/commcare/servers";
import { domainFeatureFlag } from "@/lib/commcare/surface/gates";
import { applyBlueprintChangeProposal } from "@/lib/db/__tests__/admittedWriterTestHelpers";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { materializeCaseStoreSchemas } from "@/lib/db/materializeCaseStoreSchemas";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import { createBlueprintDocStore } from "@/lib/doc/store";
import { literal, term } from "@/lib/domain/expression";
import { moduleFormsReadSearch } from "@/lib/domain/modules";
import { declaredPlatforms, PLATFORM_FEATURES } from "@/lib/domain/platforms";
import { proseText } from "@/lib/domain/prose";
import { webChoiceWidgetUsesLabels } from "@/lib/domain/questionDisplay";
import { prepareExportBoundary } from "@/lib/export/boundaryValidation";
import {
	readManagedTableReview,
	takeOverManagedLookupTableInTransaction,
} from "@/lib/lookup/managed";
import {
	getLookupFixtureData,
	getLookupTable,
	getLookupTableWindow,
	replaceLookupRows,
	updateLookupTableTag,
} from "@/lib/lookup/service";
import { authorizeLookupWriteInTransaction } from "@/lib/lookup/writerTransaction";
import {
	caseListActionReturn,
	previewRegisterAction,
} from "@/lib/preview/caseListRegistration";
import { choiceWidgetAnswer } from "@/lib/preview/choiceWidgetAnswer";
import {
	androidDevice,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import {
	loadCasesAction,
	submitFormAction,
} from "@/lib/preview/engine/caseDataBinding";
import { blueprintRevisionDigest } from "@/lib/preview/engine/caseDataBindingClient";
import { EngineController } from "@/lib/preview/engine/engineController";
import { readFormOpeningAction } from "@/lib/preview/engine/formOpeningAction";
import {
	restoreOpeningCases,
	restoreOpeningLookup,
} from "@/lib/preview/engine/formOpeningSnapshot";
import { previewAsMe, previewAsPersona } from "@/lib/preview/engine/identity";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import { packSubmissionWorkerHistory } from "@/lib/preview/engine/workerHistoryTransport";
import { previewPlatformRules } from "@/lib/preview/platform";
import { previewCaseChoiceOf } from "@/lib/preview/searchClaims";
import { createInProcessXPathWorkerFactory } from "@/lib/preview/xpath/inProcessWorkerClient";
import { XPathRuntime } from "@/lib/preview/xpath/workerClient";
import { platformOutBlock } from "@/lib/publish/bringInCopy";
import { noMatchesActionAvailable } from "@/lib/session/previewSearchState";
import {
	hqAuthoredDocument,
	loadRetainedHqApp,
	type RetainedHqAnswer,
} from "@/proof/corpus/hqAuthored";
import { importFile, PROOF_DOMAIN } from "@/proof/corpus/publish";
import {
	type PeerMediaFile,
	type PeerTable,
	type TargetPeer,
	withTargetPeer,
} from "@/proof/corpus/targetPeer";
import { edit as editServiceVisit } from "@/proof/matrix/hand/hq-service-visits/edit";
import { edit } from "@/proof/matrix/hand/hq-shared-table-journey/edit";
import type { LaneReadInput } from "@/proof/reader/laneReading";
import { bringInHqChanges, reviewHqChanges } from "../hqChanges";
import { createInputFor, reviewOf } from "../reading/__tests__/adoptionFixture";
import { createFromReview } from "../reading/create";
import { authorizeBringIn, readHqAppForReview } from "../reading/read";
import type { ReadingKey } from "../reading/types";
import { readTargetIdentity } from "../store";
import { provisionWorkers } from "../workers";
import { reloadHeadFor } from "./publishFixtures";
import { publishFromSession } from "./publishWithGrant";

const user = vi.hoisted(() => ({
	id: "journey-editor",
	name: "Visit coordinator",
	email: "visits@example.invalid",
}));
vi.mock("@/lib/auth-utils", async (original) => ({
	...(await original<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({ user, session: { id: "visit-editor-session" } }),
}));
afterEach(() => vi.unstubAllEnvs());
vi.mock("@/lib/commcare/encryption", () => ({ decrypt: vi.fn() }));
beforeEach(() => vi.mocked(decrypt).mockResolvedValue("journey-key"));

const gridMediaBytes = vi.hoisted(() => new Map<string, Buffer>());
vi.mock("@/lib/storage/media", async (original) => {
	const storage = await original<typeof import("@/lib/storage/media")>();
	const { bufferBytes } = await import("@/lib/media/randomAccess");
	const bytesAt = (key: string) => {
		const bytes = gridMediaBytes.get(key);
		if (bytes === undefined)
			throw new Error(`Missing synthetic media object ${key}.`);
		return bytes;
	};
	return {
		...storage,
		stageAssetBytes: vi.fn(
			async ({
				gcsObjectKey,
				bytes,
			}: Parameters<typeof storage.stageAssetBytes>[0]) => {
				gridMediaBytes.set(gcsObjectKey, Buffer.from(bytes));
				return { gcsObjectKey, generation: "1", checksum: "synthetic-grid" };
			},
		),
		openStagedAssetWrite({ gcsObjectKey }: { gcsObjectKey: string }) {
			const chunks: Buffer[] = [];
			return {
				write: async (chunk: Uint8Array) => {
					chunks.push(Buffer.from(chunk));
				},
				finish: async () => {
					gridMediaBytes.set(gcsObjectKey, Buffer.concat(chunks));
					return { gcsObjectKey, generation: "1", checksum: "synthetic-grid" };
				},
				abort: async () => {
					gridMediaBytes.delete(gcsObjectKey);
				},
			};
		},
		stagedObjectBytes: ({ gcsObjectKey }: { gcsObjectKey: string }) =>
			bufferBytes(bytesAt(gcsObjectKey)),
		setStagedContentType: vi.fn(async () => undefined),
		copyAssetObjectIfAbsent: vi.fn(
			async ({ sourceGcsObjectKey, destinationGcsObjectKey }) => {
				const replay = gridMediaBytes.has(destinationGcsObjectKey);
				if (!replay)
					gridMediaBytes.set(
						destinationGcsObjectKey,
						bytesAt(sourceGcsObjectKey),
					);
				return { destinationGeneration: "1", replay };
			},
		),
		deleteAssetGeneration: vi.fn(async (gcsObjectKey: string) => {
			gridMediaBytes.delete(gcsObjectKey);
		}),
		downloadAssetBytes: vi.fn(async (gcsObjectKey: string) =>
			bytesAt(gcsObjectKey),
		),
		getStoredObjectMetadata: vi.fn(async (gcsObjectKey: string) => ({
			size: bytesAt(gcsObjectKey).byteLength,
			generation: "1",
			checksum: "synthetic-grid",
			contentType: "image/png",
		})),
		streamAsset: vi.fn((gcsObjectKey: string, generation?: string) => {
			if (generation !== "1")
				throw new Error("Expected the staged media generation.");
			return Readable.from([bytesAt(gcsObjectKey)]);
		}),
	};
});
afterEach(() => gridMediaBytes.clear());

const h = setupAppStateTestDb("shared_lookup_journey_", {
	authSchema: "migrated",
});
const actorId = "journey-editor";
const projectId = "shared-clinic-project";
const credentials = {
	username: "journey-editor",
	apiKey: "journey-key",
	server: "production" as const,
};
const origin = { server: credentials.server, domain: PROOF_DOMAIN };
const overseas = { server: credentials.server, domain: "second-clinic" };
const projectScope = { projectId, actorId, role: "owner" };
const options = { onEvent: () => {} };
const base = "hq-shared-table-journey";

function body(answer: RetainedHqAnswer): Record<string, unknown> {
	return JSON.parse(answer.body ?? "") as Record<string, unknown>;
}

async function publishedApplication(peer: TargetPeer, remoteAppId: string) {
	const request = peer.requests.find(
		(request) =>
			request.method === "POST" &&
			request.contentType?.includes("multipart/form-data") &&
			request.body.includes(Buffer.from('name="app_file"')),
	);
	if (!request?.contentType)
		throw new Error("The app update did not reach the HQ import endpoint.");
	const parts = await new Response(new Uint8Array(request.body), {
		headers: { "Content-Type": request.contentType },
	}).formData();
	expect(parts.get("app_id")).toBe(remoteAppId);
	const file = parts.get("app_file");
	if (!file || typeof file === "string")
		throw new Error("The update has no app file.");
	return JSON.parse(await file.text());
}

function answersFrom(peer: MockAgent, server: ReadingKey["server"]) {
	const host = peer.get(COMMCARE_SERVERS[server].baseUrl);
	return (
		path: string,
		answer: RetainedHqAnswer,
		edited?: Record<string, unknown>,
	) => {
		host
			.intercept({ method: "GET", path })
			.reply(
				answer.status,
				edited === undefined ? (answer.body ?? "") : JSON.stringify(edited),
				{ headers: { ...answer.headers } },
			)
			.persist();
	};
}

function serveReading(
	peer: MockAgent,
	key: ReadingKey,
	first: ReturnType<typeof loadRetainedHqApp>,
	changed: boolean,
) {
	const root = `/a/${key.domain}`;
	const serve = answersFrom(peer, key.server);
	const source = body(first.source);
	const application = body(first.application);
	const counter = body(first.currentVersion);
	const revision = Number(application.version) + 1;
	if (changed) {
		source.name = application.name = "Clinic and outreach visits";
		source.version = application.version = counter.currentVersion = revision;
	}
	serve(`${root}/apps/source/${key.remoteAppId}/`, first.source, source);
	serve(
		`${root}/api/application/v1/${key.remoteAppId}/`,
		first.application,
		application,
	);
	serve(
		`${root}/apps/view/${key.remoteAppId}/current_version/`,
		first.currentVersion,
		counter,
	);
	serveLookup(first, root, serve);
	return source;
}

function serveLookup(
	first: ReturnType<typeof loadRetainedHqApp>,
	root: string,
	serve: ReturnType<typeof answersFrom>,
) {
	serve(`${root}/api/lookup_table/v1/?limit=1000`, first.lookupTables);
	const tables = body(first.lookupTables).objects as {
		id: string;
		tag: string;
	}[];
	for (const table of tables) {
		const rows = first.fixtureRows?.[table.tag];
		if (rows)
			serve(`${root}/api/fixture/v1/?fixture_type_id=${table.id}`, rows);
	}
}

function retainedWorkerRestore(file: string) {
	const { xml } = JSON.parse(
		readFileSync(
			join(process.cwd(), "proof/hq-reads/worker-choice-journeys", file),
			"utf8",
		),
	) as { xml: string };
	return {
		status: 200,
		body: xml,
		headers: { "Content-Type": "application/xml" },
	};
}

function serveWorkerFixture(
	peer: MockAgent,
	key: ReadingKey,
	retained: ReturnType<typeof loadRetainedHqApp>,
	restoreFile: string | ReturnType<typeof retainedWorkerRestore>,
	workerUsername?: string,
) {
	const root = `/a/${key.domain}`;
	const serve = answersFrom(peer, key.server);
	serve(`${root}/api/lookup_table/v1/?limit=1000`, retained.lookupTables);
	const restoreQuery = new URLSearchParams({ overwrite_cache: "true" });
	if (workerUsername) restoreQuery.set("as", workerUsername);
	serve(
		`${root}/phone/restore/?${restoreQuery}`,
		typeof restoreFile === "string"
			? retainedWorkerRestore(restoreFile)
			: restoreFile,
	);
}

function appScope(appId: string) {
	return { appId, projectId, actorUserId: actorId, role: projectScope.role };
}

async function publish(
	appId: string,
	target: typeof origin,
	hooks: {
		readonly afterHeadRead?: () => Promise<void>;
		readonly onUploadStarted?: () => void;
		readonly formEntrySyncOff?: boolean;
	} = {},
) {
	const reloadHead = reloadHeadFor(appId, actorId);
	const { doc, seq } = await reloadHead();
	await hooks.afterHeadRead?.();
	return publishFromSession({
		...target,
		scope: appScope(appId),
		doc,
		compiledAtSeq: seq,
		reloadHead,
		appName: doc.appName,
		requireHqImport: null,
		confirm: [
			...(["lookup-tables", "web-apps"] as const).map((subject) => ({
				kind: "plan-feature" as const,
				subject,
			})),
			...(hooks.formEntrySyncOff
				? [{ kind: "form-entry-sync-off" as const }]
				: []),
		],
		onUploadStarted: hooks.onUploadStarted,
	});
}

function targetPeer(
	domain: string,
	appId: string,
	username = credentials.username,
) {
	return {
		credentials: { ...credentials, username },
		domain,
		appId,
		flags: new Set<string>(),
		caseSearchEnabled: false,
		cloudcareGranted: true,
		commcareVersion: "2.57.0",
	};
}

function identities(source: Readonly<Record<string, unknown>>) {
	const [menu] = source.modules as {
		unique_id: string;
		forms: { unique_id: string; xmlns: string }[];
	}[];
	return {
		menu: menu.unique_id,
		form: menu.forms[0].unique_id,
		xmlns: menu.forms[0].xmlns,
	};
}

function fixtureTables(
	retained: ReturnType<typeof loadRetainedHqApp>,
): PeerTable[] {
	const tables = body(retained.lookupTables).objects as {
		tag: string;
		id: string;
		is_global: boolean;
		item_attributes: string[];
		fields: { field_name: string; properties: string[] }[];
	}[];
	return tables.flatMap((table) => {
		const answer = retained.fixtureRows?.[table.tag];
		if (!answer) return [];
		const rows = body(answer).objects as {
			id: string;
			fields: Record<string, string>;
		}[];
		return [
			{
				id: table.id,
				tag: table.tag,
				isGlobal: table.is_global,
				fields: table.fields.map((f) => ({
					name: f.field_name,
					properties: f.properties,
				})),
				itemAttributes: table.item_attributes,
				description: "",
				rows: rows.map(({ id, fields }) => ({
					id,
					itemAttributes: {},
					fields: Object.fromEntries(
						Object.entries(fields).map(([name, value]) => [
							name,
							[{ value, properties: {} }],
						]),
					),
				})),
			},
		];
	});
}

async function seedPublisher() {
	await h.seedProjectMember(actorId, projectId, "owner");
	await h
		.db()
		.insertInto("user_settings")
		.values({
			user_id: actorId,
			commcare_username: credentials.username,
			commcare_api_key: "ciphertext",
			commcare_server: origin.server,
			approved_domains: JSON.stringify(
				[origin, overseas].map(({ domain }) => ({
					name: domain,
					displayName: domain,
				})),
			),
			updated_at: new Date(),
		})
		.execute();
}

it("keeps the source app and its shared lookup through renewed consent, publish, and manual delivery", async () => {
	const retained = loadRetainedHqApp(base);
	const remoteAppId = String(body(retained.application).id);
	const key = { ...origin, projectId, remoteAppId };
	await seedPublisher();
	const actor = await authorizeBringIn(actorId, projectId);
	if (!actor)
		throw new Error(
			"The fixture Project owner needs to be able to bring in the app.",
		);
	const reviewed = await withHttpPeer(async (peer) => {
		serveReading(peer, key, retained, false);
		return reviewOf(await readHqAppForReview(actor, key, options));
	});
	const { created, reviewedSource } = await withHttpPeer(async (peer) => {
		const reviewedSource = serveReading(peer, key, retained, true);
		const stale = await createFromReview(
			actor,
			createInputFor(key, reviewed),
			options,
		);
		if (stale.kind !== "changed" || stale.now.kind !== "review")
			throw new Error(JSON.stringify(stale));
		expect(stale.now.reviewDigest).not.toBe(reviewed.reviewDigest);
		expect(
			await h
				.db()
				.selectFrom("lookup_tables")
				.select("id")
				.where("project_id", "=", projectId)
				.execute(),
		).toEqual([]);
		expect(
			await h
				.db()
				.selectFrom("apps")
				.select("id")
				.where("project_id", "=", projectId)
				.execute(),
		).toEqual([]);
		return {
			created: await createFromReview(
				actor,
				createInputFor(key, stale.now),
				options,
			),
			reviewedSource,
		};
	});
	if (created.kind !== "created") throw new Error(JSON.stringify(created));
	const appId = created.receipt.appId;
	const head = reloadHeadFor(appId, actorId);
	const firstDoc = (await head()).doc;
	const [tableId] = extractLookupReferenceTargets(firstDoc).tableIds;
	if (!tableId)
		throw new Error("The adopted app needs to read the shared table.");
	const site = Object.values(firstDoc.fields).find(
		(field) => field.id === "site",
	);
	if (site?.kind !== "single_select" || site.optionsSource.kind !== "lookup")
		throw new Error("The adopted visit needs its lookup question.");
	const initial = await getLookupTable(projectScope, tableId);
	const code = initial.columns.find((column) => column.wireName === "code");
	const label = initial.columns.find((column) => column.wireName === "name");
	if (!code || !label)
		throw new Error("The shared table needs its code and name.");
	expect(
		initial.rows.map((row) => [row.values[code.id], row.values[label.id]]),
	).toEqual([
		["north", "Hill clinic"],
		["south", "River clinic"],
	]);
	expect(initial.hq).toMatchObject({
		managedBy: "commcare-hq",
		...origin,
		remoteId: fixtureTables(retained)[0].id,
	});
	const sibling = await h.seedAppWithBlueprint(
		buildDoc({
			appName: "Outreach visits",
			modules: [
				{
					name: "Outreach",
					forms: [
						{
							uuid: testUuid("outreach-form"),
							name: "Outreach",
							type: "survey",
							fields: [
								{
									kind: "single_select",
									id: "site",
									optionsSource: site.optionsSource,
								},
							],
						},
					],
				},
			],
		}),
		{ owner: actorId, projectId },
	);
	const siblingHead = reloadHeadFor(sibling, actorId);
	const siblingBefore = await siblingHead();
	expect(extractLookupReferenceTargets(siblingBefore.doc).tableIds).toEqual([
		tableId,
	]);
	const nativeTable = fixtureTables(retained)[0];

	const adoptedBefore = await readTargetIdentity(appScope(appId), origin);
	expect(adoptedBefore.entities).toHaveLength(2);

	const siblingRemoteId = "published-outreach";
	const siblingIdentities = await withTargetPeer(
		targetPeer(origin.domain, siblingRemoteId),
		async (peer) => {
			peer.holdTables([nativeTable]);
			const result = await publish(sibling, origin);
			if (!result.landed) throw new Error(JSON.stringify(result.refusal));
			expect(result.hqAppAction).toBe("created");
			expect(result.sent.map((resource) => resource.kind)).toEqual(["app"]);
			expect(
				peer.requests.filter(({ method }) => method === "POST"),
			).toHaveLength(2);
			const held = peer.snapshot();
			expect(held.tables).toEqual([nativeTable]);
			if (!held.source)
				throw new Error("HQ needs the sibling's published app.");
			expect(peer.unexpected).toEqual([]);
			return identities(held.source);
		},
	);
	const publishedSource = await withTargetPeer(
		targetPeer(origin.domain, remoteAppId),
		async (peer) => {
			peer.holdTables([nativeTable]);
			peer.holdSource(reviewedSource);
			const initialPublish = await publish(appId, origin);
			if (!initialPublish.landed)
				throw new Error(JSON.stringify(initialPublish.refusal));
			expect(initialPublish.hqAppAction).toBe("updated");
			expect(initialPublish.sent.map((resource) => resource.kind)).toEqual([
				"app",
			]);
			const beforeEdit = peer.snapshot();
			if (!beforeEdit.source) throw new Error("HQ needs the first publish.");
			expect(beforeEdit.source.langs).toEqual(["en", "fra"]);
			expect(identities(beforeEdit.source)).toEqual(
				identities(body(retained.application)),
			);
			expect(beforeEdit.tables).toEqual([nativeTable]);
			expect(await readTargetIdentity(appScope(appId), origin)).toEqual(
				adoptedBefore,
			);
			await applyBlueprintChangeProposal({
				appId,
				userId: actorId,
				expectedProjectId: projectId,
				batchId: crypto.randomUUID(),
				kind: "autosave",
				guard: { mutations: edit(firstDoc) },
			});

			const result = await publish(appId, origin);
			if (!result.landed) throw new Error(JSON.stringify(result.refusal));
			expect(result.hqAppAction).toBe("updated");
			expect(result.sent.map((resource) => resource.kind)).toEqual(["app"]);
			const held = peer.snapshot();
			expect(held.tables).toEqual([nativeTable]);
			expect(held.source?.langs).toEqual(["fra", "en"]);
			if (!held.source) throw new Error("HQ needs the edited source.");
			// HQ's source download remints form IDs. The application resource
			// names the working form the publish must preserve.
			expect(identities(held.source)).toEqual(
				identities(body(retained.application)),
			);
			expect(identities(held.source)).not.toEqual(siblingIdentities);
			expect(
				peer.requests
					.filter(({ method }) => method === "POST")
					.map(({ path }) => path),
			).toEqual([
				`/a/${origin.domain}/apps/api/import_app/`,
				`/a/${origin.domain}/apps/api/import_app/`,
			]);
			expect(peer.unexpected).toEqual([]);
			return held.source;
		},
	);
	await withTargetPeer(targetPeer(origin.domain, remoteAppId), async (peer) => {
		peer.holdTables([nativeTable]);
		peer.holdSource(publishedSource);
		const started = vi.fn();
		try {
			await expect(
				publish(appId, origin, {
					afterHeadRead: () =>
						h.seedProjectMember(actorId, projectId, "viewer"),
					onUploadStarted: started,
				}),
			).rejects.toMatchObject({ code: "not_found" });
			expect(started).not.toHaveBeenCalled();
			expect(peer.requests.every(({ method }) => method === "GET")).toBe(true);
			expect(peer.snapshot().tables).toEqual([nativeTable]);
			expect(peer.snapshot().source).toEqual(publishedSource);
			expect(peer.unexpected).toEqual([]);
		} finally {
			await h.seedProjectMember(actorId, projectId, "owner");
		}
	});
	expect(await readTargetIdentity(appScope(appId), origin)).toEqual(
		adoptedBefore,
	);
	expect(await siblingHead()).toEqual(siblingBefore);

	const catalog = await getLookupFixtureData(projectScope, [tableId], "export");
	const edited = await head();
	const authored = await hqAuthoredDocument(retained);
	const file = new AdmZip(
		await importFile(
			{
				...authored,
				doc: toPersistableDoc(edited.doc),
				lookup: catalog,
				compiledAtSeq: edited.seq,
			},
			origin.domain,
			adoptedBefore.projectSearches ?? [],
		),
	);
	const appFile = file
		.getEntries()
		.find((entry) => entry.entryName.endsWith(".json"));
	expect(
		JSON.parse(appFile?.getData().toString("utf-8") ?? "null")?.langs,
	).toEqual(["fra", "en"]);
	expect(file.readAsText("README.txt")).toContain(
		"uses the existing table in nova-proof",
	);
	expect(file.readAsText("README.txt")).toContain("selected-table export");
	expect(
		file.getEntries().some(({ entryName }) => entryName.endsWith(".xlsx")),
	).toBe(false);

	await withHttpPeer(async (peer) => {
		// Confirm the origin has readable rows before checking that the
		// second project space still needs its own destination binding.
		serveLookup(retained, `/a/${key.domain}`, answersFrom(peer, key.server));
		const upload = vi.fn();
		const refused = await publish(appId, overseas, { onUploadStarted: upload });
		if (refused.landed)
			throw new Error("An incomplete destination accepted a direct publish.");
		expect(refused.refusal).toMatchObject({
			phase: "preflight",
			failure: { code: "app_not_ready" },
		});
		expect(JSON.stringify(refused.refusal.failure)).toContain("visit_sites");
		expect(upload).not.toHaveBeenCalled();
		const calls = peer.getCallHistory()?.calls() ?? [];
		expect(calls.every(({ method }) => method === "GET")).toBe(true);
		expect(calls.map(({ fullUrl }) => fullUrl)).toContain(
			`${COMMCARE_SERVERS[origin.server].baseUrl}/a/${origin.domain}/api/fixture/v1/?fixture_type_id=${nativeTable.id}`,
		);
	});
	await expect(
		updateLookupTableTag(projectScope, {
			tableId,
			expectedTableRevision: initial.tableRevision,
			tag: "another_name",
		}),
	).rejects.toMatchObject({ code: "managed_in_hq" });
	const final = await getLookupTable(projectScope, tableId);
	if (!initial.hq || !final.hq)
		throw new Error("Both reads need the HQ source.");
	const { refreshedAt: firstReadAt, ...initialSource } = initial.hq;
	const { refreshedAt: lastReadAt, ...finalSource } = final.hq;
	expect(Date.parse(lastReadAt)).toBeGreaterThanOrEqual(
		Date.parse(firstReadAt),
	);
	expect(finalSource).toEqual(initialSource);
	expect(final.tableRevision).toBe(initial.tableRevision);
	expect(final.rows).toEqual(initial.rows);
}, 45_000);

async function seedSignedPreview() {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic service visit proof secret");
	await seedPublisher();
	await h.pool().query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		["visit-editor-session", actorId],
	);
}

async function acceptLaterEdit(
	appId: string,
	key: ReadingKey,
	later: ReturnType<typeof loadRetainedHqApp>,
	description: RegExp,
	serveAdditionalReads?: (peer: MockAgent) => void,
) {
	await withHttpPeer(async (peer) => {
		serveReading(peer, key, later, false);
		serveAdditionalReads?.(peer);
		const scope = appScope(appId);
		const offered = await reviewHqChanges(scope, origin, options);
		if (offered.kind !== "changes") throw new Error(JSON.stringify(offered));
		expect(offered.novaChanges).toEqual([]);
		expect(offered.hqChanges.join(" ")).toMatch(description);
		const accepted = await bringInHqChanges(
			scope,
			origin,
			{
				readingId: offered.readingId,
				reviewDigest: offered.reviewDigest,
				tableChoices: {},
				discardNovaChanges: false,
			},
			options,
		);
		expect(accepted.kind, JSON.stringify(accepted)).toBe("brought-in");
	});
}

/** The shared survey with two region groups before the clinic question.
 * Each can select North or South. Both clinics save S, so showing both
 * groups together lets a worker select North in one and South in the other. */
function regionalSurvey(groups: "separate" | "together" | "swapped") {
	const retained = loadRetainedHqApp(base);
	const source = body(retained.source);
	const application = body(retained.application);
	const counter = body(retained.currentVersion);
	const rows = retained.fixtureRows?.visit_sites;
	if (!rows) throw new Error("The survey needs the visit_sites table.");
	const inventory = body(rows);
	const regions = ["North", "South"];
	const sites = inventory.objects as { fields: Record<string, string> }[];
	for (const [i, site] of sites.entries()) {
		site.fields = { code: "S", name: regions[i] };
	}
	const version = Number(application.version) + (groups === "swapped" ? 1 : 0);
	source.version = application.version = counter.currentVersion = version;

	const shownFor = {
		separate: ["A", "B"],
		together: ["A", "A"],
		swapped: ["B", "A"],
	};
	const branches = shownFor[groups].map((country, i) => ({
		group: `/data/branch_${i}`,
		region: `/data/branch_${i}/region_${i}`,
		relevant: `/data/country = '${country}'`,
	}));
	const countries = ["A", "B"];
	const items = (values: string[]) =>
		values
			.map((v) => `<item><label>${v}</label><value>${v}</value></item>`)
			.join("");
	const filter = branches.map(({ region }) => `name = ${region}`).join(" or ");
	const attachments = source._attachments as Record<string, string>;
	const [form] = Object.keys(attachments);
	attachments[form] = attachments[form]
		.replace(
			"<site />",
			"<country/><branch_0><region_0/></branch_0><branch_1><region_1/></branch_1><site/>",
		)
		.replace(
			"<itext>",
			`<bind nodeset="/data/country"/>${branches
				.map(
					({ group, region, relevant }) =>
						`<bind nodeset="${group}" relevant="${relevant}"/><bind nodeset="${region}"/>`,
				)
				.join("")}<itext>`,
		)
		.replace(
			"<h:body>",
			`<h:body><select1 ref="/data/country"><label>Country</label>${items(countries)}</select1>${branches
				.map(
					({ group, region }) =>
						`<group ref="${group}"><select1 ref="${region}"><label>Region</label>${items(regions)}</select1></group>`,
				)
				.join("")}`,
		)
		.replace(
			"/visit_sites_list/visit_sites",
			`/visit_sites_list/visit_sites[${filter}]`,
		);

	// HQ's application resource summarizes groups and inline choices as
	// well as the itemset in the original form.
	const [menu] = application.modules as {
		forms: { questions: Record<string, unknown>[] }[];
	}[];
	const questions = menu.forms[0].questions;
	const site = questions[0].data_source as { nodeset: string };
	site.nodeset += `[${filter}]`;
	const select = (path: string, values: string[], group?: string) => ({
		tag: "select1",
		type: "Select",
		value: path,
		group,
		options: values.map((value) => ({ value, translations: {} })),
	});
	questions.unshift(
		select("/data/country", countries),
		...branches.flatMap(({ group, region, relevant }) => [
			{ tag: "group", type: "Group", value: group, is_group: true, relevant },
			select(region, regions, group),
		]),
	);
	return {
		...retained,
		source: { ...retained.source, body: JSON.stringify(source) },
		application: { ...retained.application, body: JSON.stringify(application) },
		currentVersion: {
			...retained.currentVersion,
			body: JSON.stringify(counter),
		},
		fixtureRows: { visit_sites: { ...rows, body: JSON.stringify(inventory) } },
	};
}

it("refuses a shared clinic code when one worker can see both clinics", async () => {
	await seedPublisher();
	const actor = await authorizeBringIn(actorId, projectId);
	if (!actor)
		throw new Error("The Project owner could not bring in the survey.");
	const original = regionalSurvey("together");
	const remoteAppId = String(body(original.application).id);
	const key = { ...origin, projectId, remoteAppId };
	await withHttpPeer(async (peer) => {
		serveReading(peer, key, original, false);
		expect(await readHqAppForReview(actor, key, options)).toMatchObject({
			kind: "account",
			findings: [
				{
					code: "table-choices-unusable",
					place: { kind: "lookup-table", tag: "visit_sites" },
				},
			],
		});
	});
});

it("brings in, reviews and publishes a shared clinic code when the clinics cannot appear together", async () => {
	await seedPublisher();
	const actor = await authorizeBringIn(actorId, projectId);
	if (!actor)
		throw new Error("The Project owner could not bring in the survey.");
	const original = regionalSurvey("separate");
	const remoteAppId = String(body(original.application).id);
	const key = { ...origin, projectId, remoteAppId };
	const appId = await withHttpPeer(async (peer) => {
		serveReading(peer, key, original, false);
		const reading = await readHqAppForReview(actor, key, options);
		const review = reviewOf(reading);
		const created = await createFromReview(
			actor,
			createInputFor(key, review),
			options,
		);
		if (created.kind !== "created") throw new Error(JSON.stringify(created));
		return created.receipt.appId;
	});
	const later = regionalSurvey("swapped");
	await acceptLaterEdit(appId, key, later, /2 questions changed/i);
	const { doc } = await reloadHeadFor(appId, actorId)();
	const site = Object.values(doc.fields).find((field) => field.id === "site");
	if (site?.kind !== "single_select" || site.optionsSource.kind !== "lookup")
		throw new Error("The clinic must still select from the source table.");
	const copy = await getLookupTable(projectScope, site.optionsSource.tableId);
	const code = copy.columns.find((column) => column.wireName === "code");
	if (!code) throw new Error("The clinic table needs a code.");
	expect(site.optionsSource.valueColumnId).toBe(code.id);
	expect(copy.rows.map((row) => row.values[code.id])).toEqual(["S", "S"]);

	const store = createBlueprintDocStore();
	store.getState().load(doc);
	const form = doc.formOrder[doc.moduleOrder[0]][0];
	const lookup = previewLookupData(
		await getLookupFixtureData(projectScope, [site.optionsSource.tableId]),
	);
	const regions = ["/data/branch_0/region_0", "/data/branch_1/region_1"];
	expect(declaredPlatforms(doc)).toEqual(["web-apps", "android"]);
	for (const device of [webAppsDevice(), androidDevice()]) {
		const controller = new EngineController(
			new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
		);
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(previewAsMe(user, doc));
			controller.setLookupData(lookup);
			expect(await controller.activateFormAsync(form)).toBe(true);
			const clinic = () => controller.store.getState()[site.uuid];
			// The accepted edit swapped the groups. Switching countries hides
			// North and must drop the old selection before South offers S again.
			for (const [country, region, label, row] of [
				["A", regions[1], "North", copy.rows[0]],
				["B", regions[0], "South", copy.rows[1]],
			] as const) {
				expect(await controller.setValueAtAsync("/data/country", country)).toBe(
					true,
				);
				const visible = controller.workerRelevantPaths();
				expect(regions.filter((path) => visible?.has(path))).toEqual([region]);
				expect(clinic()).toMatchObject({ choices: [], value: "" });
				expect(await controller.setValueAtAsync(region, label)).toBe(true);
				expect(clinic().choices).toEqual([{ key: row.id, label, value: "S" }]);
				expect(await controller.setValueAtAsync("/data/site", "S")).toBe(true);
				expect(clinic().value).toBe("S");
			}
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	}

	await withTargetPeer(targetPeer(origin.domain, remoteAppId), async (peer) => {
		const tables = fixtureTables(later);
		peer.holdTables(tables);
		peer.holdSource(body(later.source));
		const result = await publish(appId, origin);
		if (!result.landed) throw new Error(JSON.stringify(result.refusal));
		expect(result.hqAppAction).toBe("updated");
		expect(identities(await publishedApplication(peer, remoteAppId))).toEqual(
			identities(body(later.application)),
		);
		const published = peer.snapshot();
		expect(published.tables).toEqual(tables);

		// HQ moves both clinics into North. One region answer now offers
		// both rows, even though the two groups still never show together.
		const [table] = tables;
		const [north, south] = table.rows;
		const rows = [north, { ...south, fields: north.fields }];
		peer.restore({ ...published, tables: [{ ...table, rows }] });
		const before = peer.requests.length;
		const refused = await publish(appId, origin);
		expect(refused).toMatchObject({
			landed: false,
			refusal: {
				phase: "preflight",
				failure: {
					code: "app_not_ready",
					details: [expect.stringContaining("the same value in several rows")],
				},
			},
		});
		expect(peer.requests.slice(before).every((r) => r.method === "GET")).toBe(
			true,
		);
		expect(peer.unexpected).toEqual([]);
	});
});

it("edits an HQ Register form, submits from signed Preview after empty Search, and publishes to the original app", {
	timeout: 60_000,
}, async () => {
	await seedSignedPreview();
	const captured = (suffix: string) =>
		JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/empty-search-registration-media-${suffix}.json`,
				"utf8",
			),
		) as LaneReadInput;
	const reading = (capture: LaneReadInput) => {
		if (
			!capture.source ||
			!capture.application ||
			!capture.currentVersion ||
			!capture.projectData?.lookupTables
		)
			throw Error("The retained HQ source is missing one of its reads.");
		return {
			...loadRetainedHqApp(base),
			source: capture.source,
			application: capture.application,
			currentVersion: capture.currentVersion,
			lookupTables: capture.projectData.lookupTables,
			fixtureRows: capture.projectData.fixtureRows,
		};
	};
	const opening = captured("hq-source");
	const retained = reading(opening);
	const remoteAppId = String(body(retained.application).id);
	const key = { ...origin, projectId, remoteAppId };
	const actor = await authorizeBringIn(actorId, projectId);
	if (!actor || !opening.projectData)
		throw Error("The synthetic app cannot be brought in.");
	const originalData = opening.projectData;
	const flag = domainFeatureFlag("FOLLOWUP_FORMS_AS_CASE_LIST_FORM").slug;
	const serveSource = (
		peer: MockAgent,
		capture: LaneReadInput,
		readMedia: boolean,
	) => {
		const spaces = capture.projectSpaces;
		if (!spaces?.caseListActions || !capture.projectData)
			throw Error("The retained HQ project-space reads are missing.");
		const serve = answersFrom(peer, key.server);
		serve("/api/user_domains/v1/?limit=100", spaces.all);
		serve(
			`/api/user_domains/v1/?limit=100&feature_flag=${flag}`,
			spaces.caseListActions,
		);
		if (readMedia) serveCapturedProjectData(peer, key, capture.projectData);
	};
	const appId = await withHttpPeer(async (peer) => {
		serveReading(peer, key, retained, false);
		serveSource(peer, opening, true);
		const outcome = await readHqAppForReview(actor, key, options);
		if (outcome.kind === "stop")
			throw Error(
				JSON.stringify({
					outcome,
					requests: peer
						.getCallHistory()
						?.calls()
						.map(({ method, fullUrl }) => [method, fullUrl]),
				}),
			);
		const created = await createFromReview(
			actor,
			createInputFor(key, reviewOf(outcome)),
			options,
		);
		if (created.kind !== "created") throw Error(JSON.stringify(created));
		return created.receipt.appId;
	});
	const head = reloadHeadFor(appId, actorId);
	const original = (await head()).doc;
	const [module] = original.moduleOrder;
	const registration = original.modules[module]?.caseListRegistrationForm;
	if (
		registration?.kind !== "always" ||
		registration.showWhen?.kind !== "empty-search"
	)
		throw Error(
			"HQ's saved Register action no longer appears only after an empty Search.",
		);
	const action = previewRegisterAction(original, module, "web-apps");
	if (!action)
		throw Error("The Patients list did not offer its saved Register action.");
	expect(action.label).toBe("Register patient");
	const form = action.formUuid;
	const formModule = action.formModuleUuid;
	const name = Object.values(original.fields).find((f) => f.id === "case_name");
	if (name?.kind !== "text")
		throw Error("The Register form has no name question");
	const label = {
		parts: [{ kind: "text", text: "Name for this patient" }],
	} as const;
	await applyBlueprintChangeProposal({
		appId,
		userId: actorId,
		expectedProjectId: projectId,
		batchId: crypto.randomUUID(),
		kind: "autosave",
		guard: {
			mutations: [
				{
					kind: "updateField",
					uuid: name.uuid,
					targetKind: "text",
					patch: { label: proseText(label.parts[0].text) },
				},
			],
		},
	});
	const { doc, seq } = await head();
	expect(doc.fields[name.uuid]).toMatchObject({ kind: "text", label });
	expect(doc.modules[module].caseListRegistrationForm).toEqual(registration);
	await materializeCaseStoreSchemas({ appId, blueprint: doc, syncedSeq: seq });
	const cases = await withProjectContext(projectId, actorId, actorId);
	await cases.insert({
		appId,
		row: {
			case_id: "known-patient",
			case_type: "patient",
			case_name: "Existing patient",
			properties: {},
		},
	});
	const device = webAppsDevice();
	const run = testUuid("signed empty-search registration run");
	const config = doc.modules[module].caseListConfig;
	const input = config?.searchInputs?.[0];
	if (!input) throw Error("The Patients menu has no Search question");
	const search = (patient: string, submission: string) =>
		loadCasesAction({
			appId,
			moduleUuid: module,
			caseType: "patient",
			device,
			blueprint: doc,
			caseListConfig: config,
			search: true,
			previewRun: run,
			searchSubmission: submission,
			inputValues: { [input.name]: patient },
			page: { offset: 0, limit: 10 },
		});
	const matches = await search(
		"Existing patient",
		testUuid("registration existing search"),
	);
	if (matches.kind !== "rows") throw Error(JSON.stringify(matches));
	expect(matches.rows.map((row) => row.case_id)).toEqual(["known-patient"]);
	const submission = testUuid("registration empty search");
	const empty = await search("Missing patient", submission);
	if (empty.kind !== "empty") throw Error(JSON.stringify(empty));
	const searchState = {
		kind: "completed" as const,
		attempt: 1,
		submission,
		answers: { [input.name]: "Missing patient" },
		matchCount: empty.searchMatchCount ?? 0,
		resultReceipt: empty.resultReceipt,
	};
	expect(noMatchesActionAvailable(searchState)).toBe(true);
	expect(
		noMatchesActionAvailable({
			...searchState,
			matchCount: matches.searchMatchCount ?? matches.rows.length,
		}),
	).toBe(false);
	const request = {
		app: appId,
		module: formModule,
		form,
		run,
		entry: testUuid("signed empty-search registration entry"),
		blueprintDigest: await blueprintRevisionDigest(doc),
	};
	const opened = await readFormOpeningAction(request, device);
	if (opened.kind !== "opening" || !opened.projection.complete)
		throw Error(JSON.stringify(opened));
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	const controller = new EngineController();
	try {
		controller.setDocStore(store);
		controller.setPreviewDevice(device);
		controller.setPreviewIdentity(previewAsMe(user, doc));
		expect(
			await controller.activateFormAsync(
				form,
				undefined,
				restoreOpeningCases(opened.projection.cases),
				undefined,
				{
					appId,
					boundCases: [],
					menuSelections: {},
					openedEntryKey: request.entry,
					heldEntryValues: opened.projection.resolvedEntries,
					openingLookup: restoreOpeningLookup(opened.projection.lookup),
				},
			),
		).toBe(true);
		expect(
			await controller.setValueAtAsync("/data/case_name", "Registered in Nova"),
		).toBe(true);
		const ready = await controller.computeSubmissionMutationAsync(
			{},
			request.entry,
		);
		if (!ready) throw Error("Preview could not submit the registration");
		const result = await submitFormAction(
			{
				...ready.mutation,
				formOpening: { run, module: formModule, evidence: opened.evidence },
			},
			appId,
			request.blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
		);
		if (result.kind !== "registration") throw Error(JSON.stringify(result));
		const landing = caseListActionReturn(
			doc,
			form,
			{ hostModuleUuid: module },
			result.caseId,
		);
		expect(landing).toMatchObject({
			endsOnSearchOf: module,
			newCaseSearchModuleUuids: [module],
		});
	} finally {
		controller.dispose();
		await controller.awaitSettled();
	}
	const saved = await h
		.pool()
		.query(
			`SELECT case_type,case_name,owner_id FROM cases WHERE app_id=$1 AND project_id=$2 ORDER BY case_name`,
			[appId, projectId],
		);
	expect(saved.rows).toEqual([
		{ case_type: "patient", case_name: "Existing patient", owner_id: actorId },
		{
			case_type: "patient",
			case_name: "Registered in Nova",
			owner_id: actorId,
		},
		{ case_type: "commcare-user", case_name: user.email, owner_id: actorId },
	]);

	const nativeReopened = reading(captured("reopened-source"));
	const appIdentity = (source: Record<string, unknown>) =>
		(
			source.modules as {
				unique_id: string;
				forms: { unique_id: string; xmlns: string }[];
			}[]
		).map((menu) => [
			menu.unique_id,
			menu.forms.map((f) => [f.unique_id, f.xmlns]),
		]);
	const media: Omit<PeerMediaFile, "md5">[] = (originalData.media ?? []).map(
		(file) => ({
			id: file.multimediaId,
			mediaClass:
				file.mediaType === "CommCareAudio" ? "CommCareAudio" : "CommCareImage",
			contentType: contentTypeForCapturedMedia(file),
			bytes: Buffer.from(file.base64 ?? "", "base64"),
		}),
	);
	await withTargetPeer(
		{
			...targetPeer(origin.domain, remoteAppId),
			flags: new Set([
				"FOLLOWUP_FORMS_AS_CASE_LIST_FORM",
				"SYNC_SEARCH_CASE_CLAIM",
				"CASE_SEARCH_ADVANCED",
			]),
			caseSearchEnabled: true,
		},
		async (peer) => {
			peer.holdSource(
				{
					...body(retained.source),
					version: Number(body(retained.currentVersion).currentVersion),
				},
				media,
			);
			const result = await publish(appId, origin, { formEntrySyncOff: true });
			if (!result.landed) throw Error(JSON.stringify(result.refusal));
			expect(result.hqAppAction).toBe("updated");
			const outbound = await publishedApplication(peer, remoteAppId);
			expect(outbound).toEqual(
				JSON.parse(
					readFileSync(
						"proof/hq-reads/worker-choice-journeys/empty-search-registration-media-nova-publish.json",
						"utf8",
					),
				),
			);
			expect(appIdentity(outbound)).toEqual(
				appIdentity(body(nativeReopened.application)),
			);
			expect(peer.unexpected).toEqual([]);
		},
	);
	const published = await h
		.db()
		.selectFrom("app_deployment_baselines")
		.select(["origin", "nova_revision"])
		.where("remote_app_id", "=", remoteAppId)
		.executeTakeFirstOrThrow();
	expect(published.origin).toBe("push");
	expect(Number(published.nova_revision)).toBe(seq);
	const later = captured("later-source");
	if (!later.projectData)
		throw Error("The later HQ source has no project data");

	await acceptLaterEdit(
		appId,
		key,
		reading(later),
		/1 question changed/i,
		(peer) => serveSource(peer, later, false),
	);
	expect((await head()).doc.fields[name.uuid]).toMatchObject({
		kind: "text",
		label: proseText("Patient name in the register"),
	});
	expect((await head()).doc.modules[module].caseListRegistrationForm).toEqual(
		registration,
	);
});

it("brings in an HQ service visit, edits it, submits its signed Preview, and updates the source app", async () => {
	await seedSignedPreview();
	const captures = JSON.parse(
		readFileSync(
			join(
				process.cwd(),
				"proof/hq-reads/worker-choice-journeys/service-visit-journey.json",
			),
			"utf8",
		),
	) as {
		opening: Pick<
			ReturnType<typeof loadRetainedHqApp>,
			| "source"
			| "application"
			| "currentVersion"
			| "fixtureRows"
			| "lookupTables"
		>;
		later: Pick<
			ReturnType<typeof loadRetainedHqApp>,
			"source" | "application" | "currentVersion"
		>;
	};
	const retained = {
		...loadRetainedHqApp("hq-service-visits"),
		...captures.opening,
	};
	const remoteAppId = String(body(retained.application).id);
	const key = { ...origin, projectId, remoteAppId };
	const actor = await authorizeBringIn(actorId, projectId);
	if (!actor) throw new Error("The owner could not open the Project");
	const { appId, source } = await withHttpPeer(async (peer) => {
		const source = serveReading(peer, key, retained, false);
		const review = reviewOf(await readHqAppForReview(actor, key, options));
		const created = await createFromReview(
			actor,
			createInputFor(key, review),
			options,
		);
		if (created.kind !== "created") throw new Error(JSON.stringify(created));
		return { appId: created.receipt.appId, source };
	});
	const head = reloadHeadFor(appId, actorId);
	await applyBlueprintChangeProposal({
		appId,
		userId: actorId,
		expectedProjectId: projectId,
		batchId: crypto.randomUUID(),
		kind: "autosave",
		guard: { mutations: editServiceVisit((await head()).doc) },
	});
	const { doc, seq } = await head();
	const service = Object.values(doc.fields).find((f) => f.id === "service");
	if (
		service?.kind !== "single_select" ||
		service.optionsSource.kind !== "query"
	)
		throw new Error("The service question lost its source");
	await materializeCaseStoreSchemas({ appId, blueprint: doc, syncedSeq: seq });
	const cases = await withProjectContext(projectId, actorId, actorId);
	for (const [site, code, name] of [
		["north", "test", "Testing"],
		["south", "reach", "Outreach"],
		["north", "check", "Checkup"],
	]) {
		await cases.insert({
			appId,
			row: {
				case_id: testUuid(`service-${code}`),
				case_type: "visit",
				case_name: name,
				properties: { work_site: site, service_code: code },
			},
		});
	}
	const module = doc.moduleOrder[0];
	const form = doc.formOrder[module][0];
	const device = webAppsDevice();
	const request = {
		app: appId,
		module,
		form,
		run: crypto.randomUUID(),
		entry: testUuid("service-visit-entry"),
		blueprintDigest: await blueprintRevisionDigest(doc),
	};
	const opened = await readFormOpeningAction(request, device);
	if (opened.kind !== "opening" || !opened.projection.complete)
		throw new Error(JSON.stringify(opened));
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	const controller = new EngineController();
	try {
		controller.setDocStore(store);
		controller.setPreviewDevice(device);
		controller.setPreviewIdentity(previewAsMe(user, doc));
		await controller.activateFormAsync(
			form,
			undefined,
			restoreOpeningCases(opened.projection.cases),
			undefined,
			{
				appId,
				boundCases: [],
				menuSelections: {},
				openedEntryKey: request.entry,
				heldEntryValues: opened.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opened.projection.lookup),
			},
		);
		const choices = () =>
			controller.store
				.getState()
				[service.uuid].choices?.map(({ label, value }) => [label, value]);
		expect(
			await controller.setValueAtAsync("/data/visit_name", "Visit from Nova"),
		).toBe(true);
		expect(await controller.setValueAtAsync("/data/site", "north")).toBe(true);
		expect(choices()).toEqual([
			["Checkup", "check"],
			["Testing", "test"],
		]);
		expect(await controller.setValueAtAsync("/data/service", "test")).toBe(
			true,
		);
		expect(await controller.setValueAtAsync("/data/site", "south")).toBe(true);
		expect(choices()).toEqual([["Outreach", "reach"]]);
		expect(await controller.setValueAtAsync("/data/service", "reach")).toBe(
			true,
		);
		const ready = await controller.computeSubmissionMutationAsync(
			{},
			request.entry,
		);
		if (!ready) throw new Error("Preview did not finish the registration");
		const submitted = await submitFormAction(
			{
				...ready.mutation,
				formOpening: { run: request.run, module, evidence: opened.evidence },
			},
			appId,
			request.blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
		);
		expect(submitted).toMatchObject({ kind: "registration" });
	} finally {
		controller.dispose();
		await controller.awaitSettled();
	}
	const saved = await h
		.pool()
		.query(
			"SELECT case_type, properties->>'service_code' AS code, properties->>'work_site' AS site FROM cases WHERE app_id=$1 AND case_name=$2",
			[appId, "Visit from Nova"],
		);
	expect(saved.rows).toEqual([
		{ case_type: "visit", code: "reach", site: "south" },
	]);
	await withTargetPeer(targetPeer(origin.domain, remoteAppId), async (peer) => {
		const lookup = fixtureTables(retained)[0];
		peer.holdTables([lookup]);
		peer.holdSource(source);
		const sent = await publish(appId, origin);
		if (!sent.landed) throw new Error(JSON.stringify(sent.refusal));
		expect(sent.hqAppAction).toBe("updated");
		const received = peer.snapshot();
		if (!received.source)
			throw new Error("The source app did not receive the edited form");
		expect(identities(received.source)).toEqual(
			identities(body(retained.application)),
		);
		expect(JSON.stringify(received.source)).toContain(
			"Which service did the person visit?",
		);
		// The pinned HQ editor and worker journey receives this same app file.
		expect(await publishedApplication(peer, remoteAppId)).toEqual(
			JSON.parse(
				readFileSync(
					"proof/hq-reads/worker-choice-journeys/service-visit-journey-update.json",
					"utf8",
				),
			),
		);
		expect(received.tables).toEqual([lookup]);
		expect(peer.unexpected).toEqual([]);
	});
	const later = { ...retained, ...captures.later };
	expect(body(later.application).id).toBe(remoteAppId);
	expect(identities(body(later.application))).toEqual(
		identities(body(retained.application)),
	);
	await acceptLaterEdit(appId, key, later, /visit/i);
	const refreshed = (await head()).doc;
	const fromHq = Object.values(refreshed.fields).find(
		(f) => f.id === "visit_name",
	);
	if (fromHq?.kind !== "text")
		throw new Error("HQ lost the visit name question");
	expect(fromHq.label).toEqual({
		parts: [{ kind: "text", text: "Name for this visit" }],
	});
	expect(refreshed.fields[service.uuid]).toEqual(doc.fields[service.uuid]);
	expect(Object.keys(refreshed.fields).sort()).toEqual(
		Object.keys(doc.fields).sort(),
	);
});

it("brings in the HQ message that updates a member and names a new linked case, then runs and publishes its edit", async () => {
	await seedSignedPreview();
	const fixture =
		"proof/hq-reads/worker-choice-journeys/advanced-confirmation-open-journey.json";
	type Capture = Pick<
		ReturnType<typeof loadRetainedHqApp>,
		| "source"
		| "application"
		| "currentVersion"
		| "lookupTables"
		| "fixtureRows"
		| "projectSpaces"
	>;
	const read = JSON.parse(readFileSync(fixture, "utf8")) as {
		opening: Capture;
		published: Record<string, unknown>;
		later: Capture;
	};
	const retained = { ...loadRetainedHqApp("hq-advanced"), ...read.opening };
	const remoteAppId = String(body(retained.application).id);
	const key = { ...origin, projectId, remoteAppId };
	const actor = await authorizeBringIn(actorId, projectId);
	if (!actor) throw new Error("The Project owner could not start a bring-in.");
	const serveSpaces = (peer: MockAgent, capture: Capture) => {
		if (!capture.projectSpaces)
			throw new Error("The source Project was not retained.");
		answersFrom(peer, key.server)(
			"/api/user_domains/v1/?limit=100",
			capture.projectSpaces.all,
		);
		if (capture.projectSpaces.flagged)
			answersFrom(peer, key.server)(
				"/api/user_domains/v1/?limit=100&feature_flag=save-only-edited-form-fields",
				capture.projectSpaces.flagged,
			);
	};
	const { appId, source } = await withHttpPeer(async (peer) => {
		const source = serveReading(peer, key, retained, false);
		serveSpaces(peer, read.opening);
		const answer = await readHqAppForReview(actor, key, options);
		if (answer.kind !== "review")
			throw new Error(
				JSON.stringify({
					answer,
					paths: peer
						.getCallHistory()
						?.calls()
						.map(({ path, searchParams }) => [path, searchParams]),
				}),
			);
		const review = reviewOf(answer);
		const created = await createFromReview(
			actor,
			createInputFor(key, review),
			options,
		);
		if (created.kind !== "created") throw new Error(JSON.stringify(created));
		return { appId: created.receipt.appId, source };
	});
	const head = reloadHeadFor(appId, actorId);
	const initial = (await head()).doc;
	const message = Object.values(initial.fields).find(
		(field) => field.id === "seen_label",
	);
	if (message?.kind !== "label" || !message.askForConfirmation)
		throw new Error("HQ's confirmation question was lost on import.");
	const edit = "Please review the name on this record";
	await applyBlueprintChangeProposal({
		appId,
		userId: actorId,
		expectedProjectId: projectId,
		batchId: crypto.randomUUID(),
		kind: "autosave",
		guard: {
			mutations: [
				{
					kind: "updateField",
					uuid: message.uuid,
					targetKind: "label",
					patch: { label: { parts: [{ kind: "text", text: edit }] } },
				},
			],
		},
	});
	const { doc, seq } = await head();
	const form = Object.values(doc.forms).find((candidate) =>
		candidate.caseOperations?.some(
			(operation) =>
				operation.action === "create" &&
				operation.writes?.some((write) => write.property === "label_copy"),
		),
	)?.uuid;
	const module =
		form && doc.moduleOrder.find((uuid) => doc.formOrder[uuid]?.includes(form));
	if (!form || !module)
		throw new Error("The original form lost its case creation action.");
	await materializeCaseStoreSchemas({ appId, blueprint: doc, syncedSeq: seq });

	const household = "label-witness-household";
	const member = "label-witness-member";
	const unrelated = "label-witness-other";
	const caseStore = await withProjectContext(projectId, actorId, actorId);
	await caseStore.insert({
		appId,
		row: {
			case_id: household,
			case_type: "household",
			case_name: "Chosen household",
			properties: { village: "First opening value" },
		},
	});
	await caseStore.insert({
		appId,
		row: {
			case_id: member,
			case_type: "member",
			case_name: "Chosen member",
			parent_case_id: household,
			properties: { notes: "From the selected member", seen: "Unconfirmed" },
		},
	});
	await caseStore.insert({
		appId,
		row: {
			case_id: unrelated,
			case_type: "member",
			case_name: "Unrelated member",
			properties: { seen: "Unchanged" },
		},
	});

	const platform = androidDevice();
	const parentMenu = doc.modules[module].parentCaseModuleUuid;
	const fromMenu = doc.forms[form].caseSelections === undefined;
	if (fromMenu && !parentMenu)
		throw new Error("The selected member lost its household menu.");

	for (const checked of [false, true]) {
		const request = {
			app: appId,
			module,
			form,
			run: crypto.randomUUID(),
			entry: crypto.randomUUID(),
			blueprintDigest: await blueprintRevisionDigest(doc),
			...(fromMenu &&
				parentMenu && {
					bound: [member],
					parentChoices: { [parentMenu]: [household] },
				}),
		};
		let opened = await readFormOpeningAction(request, platform);
		for (const caseId of fromMenu ? [] : [household, member]) {
			if (opened.kind !== "opening" || !opened.next)
				throw new Error(
					`Expected a signed choice of ${caseId}: ${JSON.stringify(opened)}`,
				);
			opened = await readFormOpeningAction(
				{
					...request,
					previous: opened.evidence,
					choice: { selection: opened.next.selectionUuid, caseId },
				},
				platform,
			);
		}
		if (opened.kind !== "opening" || opened.next || !opened.projection.complete)
			throw new Error(
				`The signed form did not open: ${JSON.stringify(opened)}`,
			);
		const { projection, evidence } = opened;
		expect(projection.choices.map(({ caseId }) => caseId)).toEqual(
			fromMenu ? [] : [household, member],
		);
		const cases = restoreOpeningCases(projection.cases);
		const byId = new Map(
			cases.rows.map((row) => [row.case_id, previewCaseChoiceOf(row)]),
		);
		const choice = (caseId: string) => {
			const item = byId.get(caseId);
			if (!item)
				throw new Error(`The signed restore did not include ${caseId}.`);
			return item;
		};
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const controller = new EngineController();
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(platform);
			controller.setPreviewIdentity(previewAsMe(user, doc));
			await controller.activateFormAsync(form, undefined, cases, undefined, {
				appId,
				routeModuleUuid: module,
				boundCases: projection.primaryCaseIds.map(choice),
				entryChoices: projection.choices.map(({ selection, caseId }) => ({
					...choice(caseId),
					selectionUuid: selection,
				})),
				menuSelections:
					fromMenu && parentMenu
						? {
								[parentMenu]: {
									caseType: "household",
									cases: [choice(household)],
								},
							}
						: {},
				openedEntryKey: request.entry,
				heldEntryValues: projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(projection.lookup),
			});
			expect(doc.fields[message.uuid]).toMatchObject({
				label: { parts: [{ kind: "text", text: edit }] },
				askForConfirmation: true,
			});
			expect(
				await controller.setValueAtAsync("/data/visited_on", "2026-01-15"),
			).toBe(true);
			expect(await controller.setValueAtAsync("/data/age_seen", "7")).toBe(
				true,
			);
			expect(
				await controller.setValueAtAsync(
					"/data/notes",
					"From the selected member",
				),
			).toBe(true);
			if (checked)
				expect(
					await controller.setValueAtAsync(
						"/data/visit_details/seen_label",
						"OK",
					),
				).toBe(true);
			const validation = await controller.validateAllAsync();
			expect(validation.kind).toBe("valid");
			const ready = await controller.computeSubmissionMutationAsync(
				{ caseIds: projection.primaryCaseIds },
				request.entry,
				validation,
			);
			if (!ready)
				throw new Error("The confirmation form did not prepare a submission.");
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence },
				},
				appId,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				platform,
				undefined,
				request.run,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe(ready.mutation.kind);
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	}
	const submitted = await h.pool().query(
		`
		SELECT c.case_name AS name, c.owner_id AS owner, c.properties->>'label_copy' AS label,
			i.ancestor_id AS parent
		FROM cases c JOIN case_indices i USING(case_id)
		WHERE c.app_id=$1 AND i.identifier='parent' AND c.case_id<>$2 ORDER BY c.case_name
	`,
		[appId, member],
	);
	expect(submitted.rows).toEqual(
		["From the selected member", "OK"].map((value) => ({
			name: value,
			label: value,
			owner: actorId,
			parent: household,
		})),
	);
	const touched = await h.pool().query(
		`
		SELECT case_id, properties->>'seen' AS confirmation, properties->>'last_member_visit' AS visit
		FROM cases WHERE app_id=$1 AND case_id = ANY($2::text[]) ORDER BY case_id
	`,
		[appId, [household, member, unrelated]],
	);
	expect(touched.rows).toEqual([
		{ case_id: household, confirmation: null, visit: "2026-01-15" },
		{ case_id: member, confirmation: "OK", visit: null },
		{ case_id: unrelated, confirmation: "Unchanged", visit: null },
	]);
	await withTargetPeer(targetPeer(origin.domain, remoteAppId), async (peer) => {
		peer.holdSource({ ...source, version: body(retained.application).version });
		const sent = await publish(appId, origin);
		if (!sent.landed) throw new Error(JSON.stringify(sent.refusal));
		expect(sent.hqAppAction).toBe("updated");
		const latest = peer.snapshot().source;
		if (!latest) throw new Error("The in-place app publish did not land.");
		expect(identities(latest)).toEqual(identities(body(retained.application)));
		expect(JSON.stringify(latest)).toContain(edit);
		expect(await publishedApplication(peer, remoteAppId)).toEqual(
			read.published,
		);
		expect(peer.unexpected).toEqual([]);
	});
	const later = { ...retained, ...read.later };
	await acceptLaterEdit(appId, key, later, /1 question changed/i);
	const reopened = (await head()).doc;
	expect(reopened.fields[message.uuid]).toMatchObject({
		label: {
			parts: [{ kind: "text", text: "Review the name with the worker" }],
		},
	});
	expect(reopened.forms[form].caseOperations).toEqual(
		doc.forms[form].caseOperations,
	);
}, 60_000);

it("imports retained HQ lookup details and uses them in a signed Preview submission", {
	timeout: 60_000,
}, async () => {
	await seedSignedPreview();
	const capture = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/detached-village-details-hq-source.json",
			"utf8",
		),
	) as Pick<
		ReturnType<typeof loadRetainedHqApp>,
		| "source"
		| "application"
		| "currentVersion"
		| "fixtureRows"
		| "fixtureDetails"
		| "lookupTables"
		| "lookupDefinitions"
	>;
	const retained = {
		...loadRetainedHqApp("hq-lookups"),
		...capture,
		fixtureRows: Object.fromEntries(
			Object.entries(capture.fixtureRows ?? {}).filter(
				([tag]) => tag !== "seasons",
			),
		),
	};
	const remoteAppId = String(body(retained.application).id);
	const key = { ...origin, projectId, remoteAppId };
	const actor = await authorizeBringIn(actorId, projectId);
	if (!actor) throw new Error("The owner could not open the Project.");
	const appId = await withHttpPeer(async (peer) => {
		serveReading(peer, key, retained, false);
		serveCapturedProjectData(peer, key, {
			...capture,
			fixtureRows: retained.fixtureRows,
			media: [],
		});
		const outcome = await readHqAppForReview(actor, key, options);
		if (outcome.kind !== "review") throw new Error(JSON.stringify(outcome));
		const created = await createFromReview(
			actor,
			createInputFor(key, outcome),
			options,
		);
		if (created.kind !== "created") throw new Error(JSON.stringify(created));
		return created.receipt.appId;
	});
	const head = reloadHeadFor(appId, actorId);
	const selected = Object.values((await head()).doc.fields).find(
		(field) => field.id === "village",
	);
	if (selected?.kind !== "single_select")
		throw new Error("The village question did not survive import.");
	await applyBlueprintChangeProposal({
		appId,
		userId: actorId,
		expectedProjectId: projectId,
		batchId: crypto.randomUUID(),
		kind: "autosave",
		guard: {
			mutations: [
				{
					kind: "updateField",
					targetKind: "single_select",
					uuid: selected.uuid,
					patch: {
						label: {
							parts: [{ kind: "text", text: "Village within your zone" }],
						},
					},
				},
			],
		},
	});
	const { doc, seq } = await head();
	await materializeCaseStoreSchemas({ appId, blueprint: doc, syncedSeq: seq });
	const module = doc.moduleOrder[0];
	const form = doc.formOrder[module][0];
	const device = androidDevice();
	const request = {
		app: appId,
		module,
		form,
		run: crypto.randomUUID(),
		entry: crypto.randomUUID(),
		blueprintDigest: await blueprintRevisionDigest(doc),
	};
	await withHttpPeer(async (peer) => {
		serveWorkerFixture(
			peer,
			key,
			retained,
			"detached-village-details-restore.json",
		);
		const definitions = body(retained.lookupTables).objects as {
			id: string;
		}[];
		peer
			.get(COMMCARE_SERVERS[key.server].baseUrl)
			.intercept({ method: "GET", path: /\/lookup_table\/v1\/[a-f0-9]{32}\/$/ })
			.reply(({ path }) => {
				const id = path.split("/").at(-2) ?? "";
				const definition = definitions.find((entry) => entry.id === id);
				if (!definition) throw new Error(`Unknown lookup table ${id}`);
				return {
					statusCode: 200,
					data:
						capture.lookupDefinitions?.[id]?.body ?? JSON.stringify(definition),
					responseOptions: { headers: { "Content-Type": "application/json" } },
				};
			})
			.persist();
		const opened = await readFormOpeningAction(request, device);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const controller = new EngineController();
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(previewAsMe(user, doc));
			const active = await controller.activateFormAsync(
				form,
				undefined,
				restoreOpeningCases(opened.projection.cases),
				undefined,
				{
					appId,
					boundCases: [],
					menuSelections: {},
					openedEntryKey: request.entry,
					heldEntryValues: opened.projection.resolvedEntries,
					openingLookup: restoreOpeningLookup(opened.projection.lookup),
				},
			);
			expect(active, JSON.stringify(controller.entryStore.getState())).toBe(
				true,
			);
			const choices = () =>
				controller.store
					.getState()
					[selected.uuid].choices?.map(({ label, value }) => [label, value]);
			for (const [zone, expected] of [
				["unknown", []],
				["shore", [["Rusumo", "v3"]]],
				["valley", [["Mbeya", "v2"]]],
			] as const) {
				expect(
					await controller.setValueAtAsync("/data/farmer_name", zone),
					JSON.stringify({ zone, entry: controller.entryStore.getState() }),
				).toBe(true);
				expect(choices()).toEqual(expected);
			}
			expect(await controller.setValueAtAsync("/data/village", "v2")).toBe(
				true,
			);
			const ready = await controller.computeSubmissionMutationAsync(
				{},
				request.entry,
			);
			if (!ready)
				throw new Error("Preview could not submit the village survey.");
			const submitted = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opened.evidence },
				},
				appId,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
			);
			expect(submitted).toMatchObject({ kind: "survey" });
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	});
	await withTargetPeer(targetPeer(origin.domain, remoteAppId), async (peer) => {
		const supplies = fixtureTables({
			...retained,
			fixtureRows: capture.fixtureRows,
		});
		const tables = supplies.map((table) => ({
			...table,
			rows: table.rows.map((row) => {
				const answer = capture.fixtureDetails?.[row.id];
				if (!answer) return row;
				const detail = body(answer) as {
					fields: Record<
						string,
						{
							field_list: {
								field_value: string;
								properties: Record<string, string>;
							}[];
						}
					>;
					item_attributes: Record<string, string>;
				};
				return {
					...row,
					fields: Object.fromEntries(
						Object.entries(detail.fields).map(([name, { field_list }]) => [
							name,
							field_list.map(({ field_value, properties }) => ({
								value: field_value,
								properties,
							})),
						]),
					),
					itemAttributes: detail.item_attributes,
				};
			}),
		}));
		peer.holdTables(tables);
		peer.holdSource({
			...body(retained.source),
			version: Number(body(retained.currentVersion).currentVersion),
		});
		const restore = retainedWorkerRestore(
			"detached-village-details-restore.json",
		);
		const actual = peer.answer.bind(peer);
		vi.spyOn(peer, "answer").mockImplementation(async (request) =>
			request.method === "GET" &&
			request.path === `/a/${key.domain}/phone/restore/?overwrite_cache=true`
				? {
						status: restore.status,
						contentType: "application/xml",
						body: restore.body,
					}
				: actual(request),
		);
		const sent = await publish(appId, origin);
		if (!sent.landed) throw new Error(JSON.stringify(sent.refusal));
		expect(sent.hqAppAction).toBe("updated");
		const received = peer.snapshot();
		if (!received.source)
			throw new Error("The original HQ app did not receive the edit.");
		expect(identities(received.source)).toEqual(
			identities(body(retained.application)),
		);
		const submittedApp = await publishedApplication(peer, remoteAppId);
		expect(submittedApp).toEqual(
			JSON.parse(
				readFileSync(
					"proof/hq-reads/worker-choice-journeys/detached-village-details-update.json",
					"utf8",
				),
			),
		);
		expect(received.tables).toEqual(tables);
		expect(peer.unexpected).toEqual([]);
	});
	const published = await h
		.db()
		.selectFrom("app_deployment_baselines")
		.select(["origin", "nova_revision", "reviewed_remote_revision"])
		.where("remote_app_id", "=", remoteAppId)
		.executeTakeFirstOrThrow();
	expect(published.origin).toBe("push");
	expect(Number(published.nova_revision)).toBe((await head()).seq);
	const later = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/detached-village-details-later.json",
			"utf8",
		),
	) as typeof capture;
	const laterReading = {
		...retained,
		...later,
		fixtureRows: retained.fixtureRows,
	};
	await acceptLaterEdit(
		appId,
		key,
		laterReading,
		/1 question changed/i,
		(peer) =>
			serveCapturedProjectData(peer, key, {
				...later,
				fixtureRows: retained.fixtureRows,
				media: [],
			}),
	);
	expect((await head()).doc.fields[selected.uuid]).toMatchObject({
		label: { parts: [{ kind: "text", text: "Pick a village in your zone" }] },
		optionsSource: selected.optionsSource,
	});
});

it.each(["copy-restored-case", "copy-restored-case-hidden"])(
	"imports %s, checks the selected case leaf in signed Preview, and publishes the edit",
	{ timeout: 60_000 },
	async (fixture) => {
		await seedSignedPreview();
		const captured = JSON.parse(
			readFileSync(
				join(
					process.cwd(),
					`proof/hq-reads/worker-choice-journeys/${fixture}.json`,
				),
				"utf8",
			),
		) as Pick<
			ReturnType<typeof loadRetainedHqApp>,
			| "application"
			| "source"
			| "currentVersion"
			| "lookupTables"
			| "projectSpaces"
		>;
		const retained = { ...loadRetainedHqApp("hq-questions"), ...captured };
		const remoteAppId = String(body(retained.application).id);
		const key = { ...origin, projectId, remoteAppId };
		const actor = await authorizeBringIn(actorId, projectId);
		if (!actor) throw new Error("The editor could not open the project.");
		const { appId, source } = await withHttpPeer(async (peer) => {
			const source = serveReading(peer, key, retained, false);
			const review = reviewOf(await readHqAppForReview(actor, key, options));
			const created = await createFromReview(
				actor,
				createInputFor(key, review),
				options,
			);
			if (created.kind !== "created") throw new Error(JSON.stringify(created));
			return { appId: created.receipt.appId, source };
		});
		const head = reloadHeadFor(appId, actorId);
		const original = (await head()).doc;
		const module = original.moduleOrder[0],
			form = original.formOrder[module][0];
		const sourceId = Object.values(original.fields).find(
			(f) => f.id === "full_name",
		);
		if (sourceId?.kind !== "text")
			throw new Error("The HQ form has no source record ID question.");
		const label = "Which restored record should supply the value?";
		await applyBlueprintChangeProposal({
			appId,
			userId: actorId,
			expectedProjectId: projectId,
			batchId: crypto.randomUUID(),
			kind: "autosave",
			guard: {
				mutations: [
					{
						kind: "updateField",
						uuid: sourceId.uuid,
						targetKind: "text",
						patch: { label: { parts: [{ kind: "text", text: label }] } },
					},
				],
			},
		});
		const { doc, seq } = await head();
		await materializeCaseStoreSchemas({
			appId,
			blueprint: doc,
			syncedSeq: seq,
		});
		const cases = await withProjectContext(projectId, actorId, actorId);
		for (const [id, kept] of [
			["held-number", "007"],
			["held-blue", "blue"],
		]) {
			// This is the case data in the HQ restore. Seed its retained text even
			// when the current form declares the destination as a number.
			await cases.insert({
				appId,
				row: { case_id: id, case_type: "visit", case_name: id, properties: {} },
			});
			await h
				.pool()
				.query(
					"UPDATE cases SET properties=$1::jsonb WHERE app_id=$2 AND project_id=$3 AND case_id=$4",
					[JSON.stringify({ kept }), appId, projectId, id],
				);
		}
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const device = webAppsDevice();
		const blueprintDigest = await blueprintRevisionDigest(doc);
		const trialRows = async () =>
			(
				await h
					.pool()
					.query(
						"SELECT case_id,case_type,properties FROM cases WHERE app_id=$1 AND project_id=$2 ORDER BY case_id",
						[appId, projectId],
					)
			).rows;
		for (const [id, age, expected] of [
			["held-number", 19, "007"],
			["held-blue", 19, "blue"],
			["held-blue", 21, 21],
			["held-blue", 20, 12],
		] as const) {
			const run = crypto.randomUUID(),
				entry = testUuid(crypto.randomUUID());
			// Preview's form screen opens the entry and submits it with its
			// recorded worker history (`FormEntryScreen.tsx`, `FormScreen.tsx`).
			const opened = await readFormOpeningAction(
				{
					app: appId,
					module,
					form,
					run,
					entry,
					blueprintDigest,
				},
				device,
			);
			if (opened.kind !== "opening" || !opened.projection.complete)
				throw new Error(JSON.stringify(opened));
			const snapshot = restoreOpeningCases(opened.projection.cases);
			const before = await trialRows();
			expect(
				snapshot.rows.find((row) => row.case_id === id)?.properties.kept,
			).toBe(id === "held-number" ? "007" : "blue");
			// Preview evaluates the form in its XPath worker, which records the
			// worker's history (`FormScreen.tsx`).
			const controller = new EngineController(
				new XPathRuntime({
					workerFactory: createInProcessXPathWorkerFactory(),
				}),
			);
			try {
				controller.setDocStore(store);
				controller.setPreviewDevice(device);
				controller.setPreviewIdentity(previewAsMe(user, doc));
				await controller.activateFormAsync(
					form,
					undefined,
					snapshot,
					undefined,
					{
						appId,
						boundCases: [],
						menuSelections: {},
						openedEntryKey: entry,
						heldEntryValues: opened.projection.resolvedEntries,
						openingLookup: restoreOpeningLookup(opened.projection.lookup),
					},
				);
				expect(await controller.setValueAtAsync("/data/full_name", id)).toBe(
					true,
				);
				expect(await controller.setValueAtAsync("/data/age", String(age))).toBe(
					true,
				);
				// Submit as Preview's form screen does: validate the form, send
				// the verdict with the answers, and carry the recorded history
				// as its archive (`FormScreen.tsx`).
				const checked = await controller.validateAllAsync();
				expect(checked.kind).toBe("valid");
				const ready = await controller.computeSubmissionMutationAsync(
					{},
					entry,
					checked,
				);
				if (!ready) throw new Error("The case copy produced no submission.");
				const packed = await packSubmissionWorkerHistory(ready.mutation);
				const saved = await submitFormAction(
					{
						...packed.mutation,
						formOpening: { run, module, evidence: opened.evidence },
					},
					appId,
					blueprintDigest,
					undefined,
					undefined,
					undefined,
					device,
					undefined,
					undefined,
					undefined,
					undefined,
					packed.historyData,
				);
				expect(saved.kind, `${id} at ${age}: ${JSON.stringify(saved)}`).toBe(
					ready.mutation.kind,
				);
			} finally {
				controller.dispose();
				await controller.awaitSettled();
			}
			const rows = await trialRows();
			const previous = new Set(before.map((row) => row.case_id));
			const created = rows.filter((row) => !previous.has(row.case_id));
			expect(created).toEqual([
				{
					case_id: expect.any(String),
					case_type: "visit",
					properties: { kept: expected },
				},
			]);
			expect(rows.filter((row) => previous.has(row.case_id))).toEqual(before);
			expect(rows.find((r) => r.case_id === "held-number")?.properties).toEqual(
				{
					kept: "007",
				},
			);
			expect(rows.find((r) => r.case_id === "held-blue")?.properties).toEqual({
				kept: "blue",
			});
		}
		await withTargetPeer(
			targetPeer(origin.domain, remoteAppId),
			async (peer) => {
				peer.holdSource(source);
				const sent = await publish(appId, origin);
				if (!sent.landed) throw new Error(JSON.stringify(sent.refusal));
				expect(sent.hqAppAction).toBe("updated");
				const received = peer.snapshot().source;
				if (!received) throw new Error("The app was not uploaded.");
				expect(identities(received)).toEqual(
					identities(body(retained.application)),
				);
				expect(JSON.stringify(received)).toContain(label);
				const published = await publishedApplication(peer, remoteAppId);
				const file = join(
					process.cwd(),
					`proof/hq-reads/worker-choice-journeys/${fixture}-update.json`,
				);
				expect(published).toEqual(JSON.parse(readFileSync(file, "utf8")));
				expect(peer.unexpected).toEqual([]);
			},
		);
		const later = {
			...retained,
			...JSON.parse(
				readFileSync(
					join(
						process.cwd(),
						`proof/hq-reads/worker-choice-journeys/${fixture}-later.json`,
					),
					"utf8",
				),
			),
		};
		expect(body(later.application).id).toBe(remoteAppId);
		expect(identities(body(later.application))).toEqual(
			identities(body(retained.application)),
		);
		await acceptLaterEdit(appId, key, later, /Survey.*Questions/i);
		const refreshed = (await head()).doc;
		const numeric = Object.values(doc.fields).find((f) => f.id === "age");
		if (numeric?.kind !== "int")
			throw new Error("The HQ form lost its numeric question.");
		expect(refreshed.fields).toEqual({
			...doc.fields,
			[numeric.uuid]: {
				...numeric,
				label: {
					parts: [{ kind: "text", text: "Number recorded at the visit" }],
				},
			},
		});
		expect(refreshed.forms).toEqual(doc.forms);
	},
);

it.each([
	"single-duplicate",
	"checkbox-duplicate",
	"isolated-single",
	"isolated-checkbox",
])(
	"reads the HQ Search widget with two reachable shared codes (%s)",
	async (fixture) => {
		await seedPublisher();
		const base = loadRetainedHqApp("hq-search");
		const capture = JSON.parse(
			readFileSync(
				join(
					process.cwd(),
					"proof/hq-reads/worker-choice-journeys",
					`search-${fixture}.json`,
				),
				"utf8",
			),
		) as Pick<typeof base, "source" | "application" | "currentVersion"> & {
			projectData: {
				lookupTables: RetainedHqAnswer;
				fixtureRows: Record<string, RetainedHqAnswer>;
				lookupDefinitions: Record<string, RetainedHqAnswer>;
				workerRestore: { username: string; answer: RetainedHqAnswer };
			};
			projectSpaces: {
				all: RetainedHqAnswer;
				flagged: RetainedHqAnswer;
				caseListActions: RetainedHqAnswer;
			};
		};
		const retained = { ...base, ...capture, ...capture.projectData };
		const key = {
			...origin,
			projectId,
			remoteAppId: String(body(retained.application).id),
		};
		const actor = await authorizeBringIn(actorId, projectId);
		if (!actor)
			throw new Error("The Project owner could not bring in the search.");
		await h
			.db()
			.updateTable("user_settings")
			.set({ commcare_username: retained.workerRestore.username })
			.where("user_id", "=", actorId)
			.execute();
		await withHttpPeer(async (peer) => {
			serveReading(peer, key, retained, false);
			const result = await readHqAppForReview(actor, key, options);
			const review = reviewOf(result);
			expect(
				review.review.runsOn.some((c) => c.runsOnlyOn !== "android"),
				JSON.stringify(review.review.platformsOut),
			).toBe(true);
			const android = review.review.platformsOut.find(
				(p) => p.platform === "android",
			);
			if (fixture === "isolated-single") {
				expect(android?.searchFindings).toContainEqual(
					expect.objectContaining({
						code: "android-search-choice-duplicate",
						place: expect.objectContaining({ kind: "search" }),
						detail: { name: "district" },
					}),
				);
			} else if (fixture === "isolated-checkbox") {
				expect(android).toBeUndefined();
				expect(
					review.review.runsOn.some(
						(choice) => choice.runsOnlyOn !== "web-apps",
					),
				).toBe(true);
			} else {
				expect(android?.features).toContain("search-field-single-date");
				expect(android?.features).not.toContain("forms-read-search");
				expect(PLATFORM_FEATURES["forms-read-search"].android.reading).toBe(
					"different",
				);
			}
			if (android)
				expect(
					platformOutBlock(android).features,
					JSON.stringify(android),
				).not.toHaveLength(0);
			const created = await createFromReview(
				actor,
				createInputFor(key, review),
				options,
			);
			if (created.kind !== "created") throw new Error(JSON.stringify(created));
			if (!fixture.startsWith("isolated-")) {
				const { doc } = await reloadHeadFor(created.receipt.appId, actorId)();
				expect(Object.values(doc.modules).some(moduleFormsReadSearch)).toBe(
					true,
				);
			}
		});
	},
);

it.each([
	{ platform: "android", sourceKind: "district" },
	{ platform: "web-apps", sourceKind: "district" },
	{ platform: "android", sourceKind: "indexed" },
	{ platform: "android", sourceKind: "dense" },
	{ platform: "android", sourceKind: "answer-dependent" },
])(
	"imports the $sourceKind village question, submits signed $platform Preview and publishes the edit to its source HQ app",
	{ timeout: 60_000 },
	async ({ platform, sourceKind }) => {
		const dense = sourceKind === "dense";
		const projected = sourceKind === "answer-dependent";
		const sparse = sourceKind !== "district";
		const restoreFile = projected
			? "answer-dependent-villages-restore.json"
			: sparse
				? "indexed-villages-restore.json"
				: "filtered-villages-restore.json";
		const restore = retainedWorkerRestore(restoreFile);
		if (dense) {
			const extra = Array.from(
				{ length: 998 },
				(_, i) =>
					`<villages><id>extra_${i}</id><name>Village ${i}</name><alias lang="en">zzz</alias></villages>`,
			).join("");
			restore.body = restore.body
				.replace("<id>v3</id>", "<id/>")
				.replace("</villages_list>", `${extra}</villages_list>`);
		}
		await seedSignedPreview();
		const original = loadRetainedHqApp("hq-lookups");
		const capture = JSON.parse(
			readFileSync(
				join(
					process.cwd(),
					"proof/hq-reads/worker-choice-journeys",
					projected
						? "answer-dependent-villages-hq-source.json"
						: sparse
							? "indexed-villages-hq-source.json"
							: "filtered-villages.json",
				),
				"utf8",
			),
		) as Pick<
			typeof original,
			| "source"
			| "application"
			| "currentVersion"
			| "lookupTables"
			| "fixtureRows"
			| "lookupDefinitions"
		> & {
			fixtureListErrors?: Record<
				string,
				{ exception: string; function: string }
			>;
		};
		const web = platform === "web-apps";
		const retained = {
			...original,
			...capture,
			...(web
				? (JSON.parse(
						readFileSync(
							join(
								process.cwd(),
								"proof/hq-reads/worker-choice-journeys/filtered-villages-web.json",
							),
							"utf8",
						),
					) as Partial<typeof capture>)
				: {}),
		};
		const remoteAppId = String(body(retained.application).id),
			key = { ...origin, projectId, remoteAppId };
		const actor = await authorizeBringIn(actorId, projectId);
		if (!actor)
			throw new Error("The Project owner could not bring in the survey.");
		function serveVillageApp(
			peer: MockAgent,
			reading: typeof retained,
			stage: "original" | "introduce" | "refresh" = "original",
			fixture = restore,
		) {
			const source = serveReading(
				peer,
				key,
				{
					...reading,
					fixtureRows: Object.fromEntries(
						Object.entries(reading.fixtureRows ?? {}).filter(
							([tag]) =>
								stage === "introduce" ||
								(stage === "refresh"
									? tag !== "crop-types"
									: original.fixtureRows?.[tag]),
						),
					),
				},
				false,
			);
			if (sparse) {
				expect(capture.fixtureListErrors).toEqual({
					villages: {
						exception: "IndexError",
						function: "fields_without_attributes",
					},
				});
				const errors = reading.fixtureListErrors ?? {};
				const tables = body(reading.lookupTables).objects as {
					id: string;
					tag: string;
				}[];
				const serve = answersFrom(peer, key.server);
				const root = `/a/${key.domain}`;
				for (const [tag, error] of Object.entries(errors)) {
					expect(error).toMatchObject({
						exception: "IndexError",
						function: "fields_without_attributes",
					});
					const table = tables.find((t) => t.tag === tag);
					const definition = table && reading.lookupDefinitions?.[table.id];
					if (!table || !definition)
						throw new Error(`Missing native lookup definition for ${tag}`);
					serve(`${root}/api/fixture/v1/?fixture_type_id=${table.id}`, {
						status: 500,
					});
					serve(`${root}/api/lookup_table/v1/${table.id}/`, definition);
				}
				serve(`${root}/phone/restore/?overwrite_cache=true`, fixture);
			}
			return source;
		}
		const { appId, source } = await withHttpPeer(async (peer) => {
			const source = serveVillageApp(peer, retained);
			const answer = await readHqAppForReview(actor, key, options);
			if (answer.kind !== "review")
				throw new Error(
					JSON.stringify({
						answer,
						requests: peer
							.getCallHistory()
							?.calls()
							.map((call) => call.path),
					}),
				);
			const review = reviewOf(answer);
			if (dense) {
				expect(review.review.runsOn.map((c) => c.runsOnlyOn)).toEqual([
					"android",
				]);
				expect(review.review.platformsOut).toContainEqual(
					expect.objectContaining({
						platform: "web-apps",
						tableFindings: [
							expect.objectContaining({
								place: { kind: "lookup-table", tag: "villages" },
							}),
						],
					}),
				);
				/* Only Web Apps' reading carries the table's finding: the review
				 * names it under Web Apps, and with Web Apps off in CommCare HQ
				 * it never says the app can run there too. */
				expect(review.review.webAppsOnInHq).toBe(false);
				expect(review.review.runsOnWhy).toBe("content");
				const webApps = review.review.platformsOut.find(
					(out) => out.platform === "web-apps",
				);
				if (!webApps) throw new Error("Web Apps is not left out.");
				const block = platformOutBlock(webApps);
				expect(block.lead).toBe(
					"This app can't run in Web Apps because of what it uses:",
				);
				expect(block.features).toEqual([
					expect.stringContaining("“villages (the field"),
				]);
				expect(
					review.review.platformsOut.some((out) => out.platform === "android"),
				).toBe(false);
			}
			if (web)
				expect(
					review.review.runsOn.find((choice) => choice.preselected)
						?.firstPublish.ids,
				).toContain("list-settings-respelled");
			const created = await createFromReview(
				actor,
				createInputFor(key, review),
				options,
			);
			if (created.kind !== "created") throw new Error(JSON.stringify(created));
			return { appId: created.receipt.appId, source };
		});
		if (sparse) {
			const source = await h
				.db()
				.selectFrom("lookup_tables")
				.select(["id", "hq_canonical"])
				.where("project_id", "=", projectId)
				.where("tag", "=", "villages")
				.executeTakeFirstOrThrow();
			expect(source.hq_canonical).toMatchObject({
				source: { inventory: "unavailable", distribution: "global" },
			});
			expect(
				await h
					.db()
					.selectFrom("lookup_rows")
					.select("id")
					.where("table_id", "=", source.id)
					.execute(),
			).toEqual([]);
		}
		const head = reloadHeadFor(appId, actorId);
		const selected = Object.values((await head()).doc.fields).find(
			(f) => f.id === "village",
		);
		if (selected?.kind !== "single_select")
			throw new Error("The village question did not survive import.");
		const label = "Which village did you visit?";
		await applyBlueprintChangeProposal({
			appId,
			userId: actorId,
			expectedProjectId: projectId,
			batchId: crypto.randomUUID(),
			kind: "autosave",
			guard: {
				mutations: [
					{
						kind: "updateField",
						uuid: selected.uuid,
						targetKind: "single_select",
						patch: { label: { parts: [{ kind: "text", text: label }] } },
					},
				],
			},
		});
		const runPreview = async (
			reading: typeof retained,
			fixture: ReturnType<typeof retainedWorkerRestore>,
			seasonLabel?: string,
		) => {
			const { doc, seq } = await head();
			await materializeCaseStoreSchemas({
				appId,
				blueprint: doc,
				syncedSeq: seq,
			});
			const module = doc.moduleOrder[0],
				form = doc.formOrder[module][0],
				device = web ? webAppsDevice() : androidDevice();
			const request = {
				app: appId,
				module,
				form,
				run: crypto.randomUUID(),
				entry: crypto.randomUUID(),
				blueprintDigest: await blueprintRevisionDigest(doc),
			};
			await withHttpPeer(async (peer) => {
				serveWorkerFixture(peer, key, reading, fixture);
				if (!seasonLabel) {
					peer
						.get(COMMCARE_SERVERS[key.server].baseUrl)
						.intercept({
							method: "GET",
							path: /^\/a\/[^/]+\/api\/lookup_table\/v1\/[a-f0-9]{32}\/$/,
						})
						.reply(({ path }) => {
							const id = path.split("/").at(-2) ?? "";
							const definition =
								reading.lookupDefinitions?.[id] ??
								original.lookupDefinitions?.[id];
							if (definition)
								return {
									statusCode: definition.status,
									data: definition.body ?? "",
									responseOptions: { headers: { ...definition.headers } },
								};
							// The pin dehydrates the same table definition on both routes.
							const listed = body(reading.lookupTables).objects as {
								id: string;
							}[];
							const selected = listed.find((table) => table.id === id);
							if (!selected)
								throw new Error(`Missing retained definition for ${id}`);
							return {
								statusCode: 200,
								data: JSON.stringify(selected),
								responseOptions: {
									headers: { "Content-Type": "application/json" },
								},
							};
						})
						.persist();
				}
				const opened = await readFormOpeningAction(request, device);
				if (opened.kind !== "opening" || !opened.projection.complete)
					throw new Error(
						JSON.stringify({
							opened,
							requests: peer
								.getCallHistory()
								?.calls()
								.map((call) => call.path),
						}),
					);
				const store = createBlueprintDocStore();
				store.getState().load(doc);
				const controller = new EngineController();
				try {
					controller.setDocStore(store);
					controller.setPreviewDevice(device);
					controller.setPreviewIdentity(previewAsMe(user, doc));
					await controller.activateFormAsync(
						form,
						undefined,
						restoreOpeningCases(opened.projection.cases),
						undefined,
						{
							appId,
							boundCases: [],
							menuSelections: {},
							openedEntryKey: request.entry,
							heldEntryValues: opened.projection.resolvedEntries,
							openingLookup: restoreOpeningLookup(opened.projection.lookup),
						},
					);
					const visits = projected
						? [
								["en", "south", "v3"],
								["fr", "east", "v3"],
							]
						: dense
							? [["d1", "Mbeya", "v2"]]
							: sparse
								? [["d1", "Rusumo", "v3"]]
								: [
										["d1", "Mbeya", "shared"],
										["d2", "Rusumo", "shared"],
									];
					for (const [district, village, code] of visits) {
						expect(
							await controller.setValueAtAsync("/data/farmer_name", district),
						).toBe(true);
						expect(
							controller.store
								.getState()
								[selected.uuid].choices?.map((c) => [c.label, c.value]),
						).toEqual([[village, code]]);
						await controller.setValueAtAsync("/data/village", code);
					}
					if (seasonLabel) {
						const crop = Object.values(doc.fields).find((f) => f.id === "crop");
						if (!crop)
							throw new Error("Missing crop choice from the reopened HQ form");
						expect(
							controller.store
								.getState()
								[crop.uuid].choices?.map((c) => [c.label, c.value]),
						).toEqual([
							[`${seasonLabel} long`, "long"],
							[`${seasonLabel} short`, "short"],
						]);
						expect(
							await controller.setValueAtAsync("/data/crop", "short"),
						).toBe(true);
						expect(controller.store.getState()[crop.uuid].value).toBe("short");
					}
					const ready = await controller.computeSubmissionMutationAsync(
						{},
						request.entry,
					);
					if (!ready)
						throw new Error("Preview could not submit the village survey.");
					const submitted = await submitFormAction(
						{
							...ready.mutation,
							formOpening: {
								run: request.run,
								module,
								evidence: opened.evidence,
							},
						},
						appId,
						request.blueprintDigest,
						undefined,
						undefined,
						undefined,
						device,
					);
					expect(submitted).toMatchObject({ kind: "survey" });
				} finally {
					controller.dispose();
					await controller.awaitSettled();
				}
			});
		};
		const { doc } = await head();
		await runPreview(retained, restore);
		await withTargetPeer(
			targetPeer(origin.domain, remoteAppId),
			async (peer) => {
				const tables = fixtureTables(retained);
				peer.holdTables(tables);
				peer.holdSource(source);
				if (sparse) {
					const root = `/a/${key.domain}`;
					const actual = peer.answer.bind(peer);
					vi.spyOn(peer, "answer").mockImplementation(async (request) => {
						if (request.method === "GET") {
							const read =
								request.path === `${root}/phone/restore/?overwrite_cache=true`
									? restore
									: request.path.startsWith(`${root}/api/lookup_table/v1/?`)
										? retained.lookupTables
										: Object.entries(capture.lookupDefinitions ?? {}).find(
												([id]) =>
													request.path === `${root}/api/lookup_table/v1/${id}/`,
											)?.[1];
							if (read)
								return {
									status: read.status,
									contentType:
										read.headers?.["Content-Type"] ?? "application/json",
									body: read.body ?? "",
								};
						}
						return actual(request);
					});
				}
				const outcome = await publish(appId, origin);
				if (!outcome.landed) throw new Error(JSON.stringify(outcome.refusal));
				expect(outcome.hqAppAction).toBe("updated");
				const received = peer.snapshot();
				if (!received.source)
					throw new Error("The source app did not receive the village survey.");
				expect(identities(received.source)).toEqual(
					identities(body(retained.application)),
				);
				expect(JSON.stringify(received.source)).toContain(label);
				const published = await publishedApplication(peer, remoteAppId);
				const updateFile = projected
					? "answer-dependent-villages-update.json"
					: sparse
						? "indexed-villages-update.json"
						: web
							? "filtered-villages-web-update.json"
							: "filtered-villages-update.json";
				expect(published).toEqual(
					JSON.parse(
						readFileSync(
							join(
								process.cwd(),
								"proof/hq-reads/worker-choice-journeys",
								updateFile,
							),
							"utf8",
						),
					),
				);
				expect(received.tables).toEqual(tables);
				expect(
					peer.requests.filter(
						(r) =>
							r.method !== "GET" &&
							/\/(?:fixtures|lookup_table(?:_item)?)\//.test(r.path),
					),
				).toEqual([]);
				expect(peer.unexpected).toEqual([]);
			},
		);
		if (sparse) {
			if (!dense && !projected) {
				// The Project previously took over its existing districts table. Its
				// rows now exceed the inline archive read during a later HQ edit.
				const { id, hq_canonical } = await h
					.db()
					.selectFrom("lookup_tables")
					.select(["id", "hq_canonical"])
					.where("project_id", "=", projectId)
					.where("tag", "=", "districts")
					.executeTakeFirstOrThrow();
				const review = await readManagedTableReview(projectId, id);
				const digest = hq_canonical?.digest;
				if (!review || typeof digest !== "string")
					throw new Error("Missing the district table review");
				await h.withTransaction(async (tx) =>
					takeOverManagedLookupTableInTransaction(
						tx,
						await authorizeLookupWriteInTransaction(tx, projectScope, "delete"),
						id,
						review,
						new Date(),
						{ sourceDigest: digest, indexedFields: [] },
					),
				);
				const districts = await getLookupTable(projectScope, id);
				const code = districts.columns.find((c) => c.wireName === "id"),
					name = districts.columns.find((c) => c.wireName === "name");
				if (!code || !name) throw new Error("Missing district columns");
				await replaceLookupRows(projectScope, {
					tableId: id,
					expectedTableRevision: districts.tableRevision,
					rows: [
						...districts.rows.map((r) => r.values),
						...Array.from({ length: 1001 }, (_, i) => ({
							[code.id]: `district_${i}`,
							[name.id]: `District ${i}`,
						})),
					],
				});
			}
			async function applyLater(
				file: string,
				stage: "original" | "introduce" | "refresh" = "original",
				base = retained,
				fixture = restore,
			) {
				const changes = JSON.parse(
					readFileSync(
						join(process.cwd(), "proof/hq-reads/worker-choice-journeys", file),
						"utf8",
					),
				) as Pick<
					typeof retained,
					"application" | "currentVersion" | "source"
				> &
					Partial<typeof retained>;
				const later = { ...base, ...changes };
				expect(identities(body(later.application))).toEqual(
					identities(body(retained.application)),
				);
				await withHttpPeer(async (peer) => {
					serveVillageApp(peer, later, stage, fixture);
					const scope = {
						...appScope(appId),
						dataGrant: {
							kind: "session" as const,
							sessionId: "visit-editor-session",
						},
					};
					const offered = await reviewHqChanges(scope, origin, options);
					if (offered.kind !== "changes")
						throw new Error(
							JSON.stringify({
								offered,
								file,
								paths: peer
									.getCallHistory()
									?.calls()
									.map((call) => call.fullUrl),
							}),
						);
					expect(offered.novaChanges).toEqual([]);
					if (stage !== "original")
						expect(offered.tables).toContainEqual(
							expect.objectContaining({
								tag: "seasons",
								standing: stage === "introduce" ? "new" : "same-managed",
								...(stage === "introduce" && { projectTable: null }),
							}),
						);
					const applyWith = (authority: typeof scope) =>
						bringInHqChanges(
							authority,
							origin,
							{
								readingId: offered.readingId,
								reviewDigest: offered.reviewDigest,
								tableChoices: {},
								discardNovaChanges: false,
							},
							options,
						);
					if (!dense && !projected && stage === "original") {
						const before = await head();
						await expect(
							applyWith({
								...scope,
								dataGrant: {
									kind: "session",
									sessionId: "expired-visit-session",
								},
							}),
						).rejects.toMatchObject({ code: "not_found", name: "LookupError" });
						expect((await head()).seq).toBe(before.seq);
					}
					const applied = await applyWith(scope);
					expect(applied.kind, JSON.stringify(applied)).toBe("brought-in");
				});
				return later;
			}
			const changed = await applyLater(
				projected
					? "answer-dependent-villages-later.json"
					: "indexed-villages-later.json",
			);
			if (projected) await runPreview(changed, restore);
			const brought = (await head()).doc;
			expect(brought.fields[selected.uuid]).toEqual(doc.fields[selected.uuid]);
			expect(
				Object.values(brought.fields).find((f) => f.id === "farmer_name"),
			).toMatchObject({
				label: {
					parts: [{ kind: "text", text: "Farmer name recorded in HQ" }],
				},
			});
			if (!dense && !projected) {
				const seasons = h
					.db()
					.selectFrom("lookup_tables")
					.select("id")
					.where("project_id", "=", projectId)
					.where("tag", "=", "seasons");
				expect(await seasons.executeTakeFirst()).toBeUndefined();
				const crop = Object.values(brought.fields).find((f) => f.id === "crop");
				if (!crop) throw new Error("Missing crop question");
				await applyLater("indexed-villages-new-table.json", "introduce");
				const { id } = await seasons.executeTakeFirstOrThrow();
				const changed = (await head()).doc;
				expect(changed.fields[selected.uuid]).toEqual(
					brought.fields[selected.uuid],
				);
				expect(changed.fields[crop.uuid]).toMatchObject({
					id: "crop",
					kind: "single_select",
					optionsSource: { kind: "lookup", tableId: id },
				});
				const table = await getLookupTable(projectScope, id);
				const column = table.columns.find((c) => c.wireName === "id");
				if (!column) throw new Error("Missing season code column");
				expect(table.rows.map((r) => r.values[column.id])).toEqual([
					"long",
					"short",
				]);
				const seasonReading = await applyLater(
					"indexed-villages-season-label.json",
					"refresh",
				);
				const refreshed = await getLookupTable(projectScope, id);
				const local = refreshed.columns.find(
					(c) => c.wireName === "local_name",
				);
				if (!local) throw new Error("Missing the season label HQ now reads");
				expect(
					refreshed.rows.map((row) => [
						row.values[column.id],
						row.values[local.id],
					]),
				).toEqual([
					["long", "Season long"],
					["short", "Season short"],
				]);
				expect((await head()).doc.fields[crop.uuid]).toMatchObject({
					optionsSource: { tableId: id, labelColumnId: local.id },
				});
				await runPreview(
					seasonReading,
					retainedWorkerRestore("indexed-villages-season-restore.json"),
					"Season",
				);
				const formBefore = (await head()).doc;
				const replaced = await applyLater(
					"season-replacement.json",
					"refresh",
					seasonReading,
				);
				const rebound = await getLookupTable(projectScope, id);
				expect(rebound.rows.map((r) => r.values)).toEqual(
					refreshed.rows.map((r) => r.values),
				);
				expect(rebound.rows[0].id).not.toEqual(refreshed.rows[0].id);
				expect(rebound.rows[1].id).toEqual(refreshed.rows[1].id);
				let last = replaced;
				for (const stage of ["sparse", "removed"] as const) {
					const receipt = retainedWorkerRestore(`season-${stage}-restore.json`);
					last = await applyLater(
						`season-${stage}.json`,
						"refresh",
						last,
						receipt,
					);
					const latest = await getLookupTableWindow(projectScope, id);
					expect(latest.rowsUnavailable).toBe(true);
					expect(latest.hq?.source?.inventory).toBe("unavailable");
					const formerName = refreshed.columns.find(
						(c) => c.wireName === "name",
					);
					if (!formerName) throw new Error("Missing original season name");
					expect(latest.hq?.goneColumnIds.includes(formerName.id)).toBe(
						stage === "removed",
					);
					expect(latest.rows).toEqual([]);
					await runPreview(last, receipt, "Current");
					if (stage === "removed") {
						await withHttpPeer(async (peer) => {
							const serve = answersFrom(peer, key.server);
							const root = `/a/${key.domain}`;
							serve(
								`${root}/api/lookup_table/v1/?limit=1000`,
								last.lookupTables,
							);
							for (const [id, definition] of Object.entries(
								last.lookupDefinitions ?? {},
							)) {
								if (
									["villages", "seasons"].includes(String(body(definition).tag))
								) {
									serve(`${root}/api/lookup_table/v1/${id}/`, definition);
								}
							}
							serve(`${root}/phone/restore/?overwrite_cache=true`, receipt);
							const current = await head();
							const result = await prepareExportBoundary({
								mode: "hq-upload",
								access: appScope(appId),
								doc: current.doc,
								compiledAtSeq: current.seq,
								lookupTarget: origin,
								attachmentTarget: null,
								archiveActor: () => ({
									appId,
									grant: { kind: "session", sessionId: "visit-editor-session" },
								}),
							});
							if (!result.ok)
								throw new Error(JSON.stringify(result.violations));
						});
					}
				}
				await applyLater("season-recovered.json", "refresh", last);
				const recovered = await getLookupTable(projectScope, id);
				expect(recovered.hq?.source?.inventory).toBe("complete");
				expect(recovered.rows.map((r) => r.id)).toEqual(
					rebound.rows.map((r) => r.id),
				);
				expect(recovered.rows.map((r) => r.values[local.id])).toEqual([
					"Current long",
					"Current short",
				]);
				expect((await head()).doc).toEqual(formBefore);
			}
		}
	},
);

function contentTypeForCapturedMedia(
	file: NonNullable<LaneReadInput["projectData"]>["media"][number],
) {
	return file.mediaType === "CommCareAudio" ? "audio/mpeg" : "image/png";
}

function serveCapturedProjectData(
	peer: MockAgent,
	key: ReadingKey,
	projectData: NonNullable<LaneReadInput["projectData"]>,
) {
	const serve = answersFrom(peer, key.server);
	const root = `/a/${key.domain}/api`;
	for (const [id, answer] of Object.entries(
		projectData.lookupDefinitions ?? {},
	))
		serve(`${root}/lookup_table/v1/${id}/`, answer);
	for (const [id, answer] of Object.entries(projectData.fixtureDetails ?? {}))
		serve(`${root}/lookup_table_item/v1/${id}/`, answer);
	const host = peer.get(COMMCARE_SERVERS[key.server].baseUrl);
	for (const file of projectData.media ?? [])
		host
			.intercept({
				method: "GET",
				path: `/hq/multimedia/file/${file.mediaType}/${file.multimediaId}/`,
			})
			.reply(file.status, Buffer.from(file.base64 ?? "", "base64"), {
				headers: { "content-type": contentTypeForCapturedMedia(file) },
			})
			.persist();
}

it("restores assigned clinic choices for each worker in the multilingual HQ grid and saves the selected case", {
	timeout: 60_000,
}, async () => {
	await seedSignedPreview();
	const publisherUsername = "journey-editor@example.invalid";
	await h
		.db()
		.updateTable("user_settings")
		.set({ commcare_username: publisherUsername })
		.where("user_id", "=", actorId)
		.execute();
	const capture = JSON.parse(
		readFileSync(
			join(
				process.cwd(),
				"proof/hq-reads/worker-choice-journeys/assigned-grid-reader-source.json",
			),
			"utf8",
		),
	) as LaneReadInput;
	const projectData = capture.projectData;
	if (
		!projectData?.lookupTables ||
		!capture.source ||
		!capture.application ||
		!capture.currentVersion
	)
		throw new Error("The pinned source is missing one of its HQ reads.");
	const reading = {
		...loadRetainedHqApp(base),
		source: capture.source,
		application: capture.application,
		currentVersion: capture.currentVersion,
		lookupTables: projectData.lookupTables,
		fixtureRows: projectData.fixtureRows,
		lookupDefinitions: projectData.lookupDefinitions,
	};
	const remoteAppId = String(body(reading.application).id);
	const key = { ...origin, projectId, remoteAppId };
	const actor = await authorizeBringIn(actorId, projectId);
	if (!actor) throw new Error("The grid builder may edit this Project.");
	const appId = await withHttpPeer(async (peer) => {
		serveReading(peer, key, reading, false);
		serveCapturedProjectData(peer, key, projectData);
		const events: string[] = [];
		const outcome = await readHqAppForReview(actor, key, {
			...options,
			onEvent: (event) => {
				if (event.type === "stage") events.push(event.stage);
			},
		});
		if (outcome.kind === "stop") {
			const requests = peer
				.getCallHistory()
				?.calls()
				.map(({ method, fullUrl }) => [method, fullUrl]);
			throw new Error(JSON.stringify({ outcome, events, requests }));
		}
		const review = reviewOf(outcome);
		const created = await createFromReview(
			actor,
			createInputFor(key, review),
			options,
		);
		if (created.kind !== "created") throw new Error(JSON.stringify(created));
		return created.receipt.appId;
	});
	const head = reloadHeadFor(appId, actorId);
	const first = await head();
	const module = first.doc.moduleOrder[0];
	const [form] = first.doc.formOrder[module];
	const fields = first.doc.fieldOrder[form].map(
		(uuid) => first.doc.fields[uuid],
	);
	const site = fields.find(({ id }) => id === "site");
	const note = fields.find(({ id }) => id === "note");
	if (site?.kind !== "single_select" || note?.kind !== "text")
		throw new Error("The imported form lost its clinic or notes question.");
	const editedNote = "Scheduled clinic visit";
	const workers = [
		{ worker: "east", language: "en", region: "east" },
		{ worker: "west", language: "fra", region: "west" },
		{ worker: "unassigned", language: "en", region: null },
	].map(({ worker, language, region }) => ({
		worker,
		language,
		region,
		persona: {
			uuid: testUuid(`assigned-grid-${worker}-persona`),
			name: `${worker} worker`,
		},
		username: `${worker}-worker@${key.domain}.commcarehq.org`,
		workerId: `${worker}-worker`,
	}));
	await applyBlueprintChangeProposal({
		appId,
		userId: actorId,
		expectedProjectId: projectId,
		batchId: crypto.randomUUID(),
		kind: "autosave",
		guard: {
			mutations: [
				...workers.map(({ persona }) => ({
					kind: "addPersona" as const,
					persona,
				})),
				{
					kind: "updateField",
					targetKind: "text",
					uuid: note.uuid,
					patch: { default_value: term(literal(editedNote)) },
				},
			],
		},
	});
	const { doc, seq } = await head();
	function serveWorkerSearch(peer: MockAgent, selected: typeof workers) {
		const search = new URLSearchParams({
			q: selected.map(({ username }) => `username:"${username}"`).join(" OR "),
		});
		search.append("fields", "id");
		search.append("fields", "username");
		search.set("limit", String(selected.length * 4));
		answersFrom(peer, key.server)(
			`/a/${key.domain}/api/bulk-user/v1/?${search}`,
			{
				status: 200,
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					objects: selected.map(({ workerId, username }) => ({
						id: workerId,
						username,
					})),
				}),
			},
		);
	}
	await withHttpPeer(async (peer) => {
		serveWorkerSearch(peer, workers);
		const host = peer.get(COMMCARE_SERVERS[key.server].baseUrl);
		const posted: Record<string, unknown>[] = [];
		for (const { workerId } of workers) {
			host
				.intercept({
					method: "PUT",
					path: `/a/${key.domain}/api/user/v1/${workerId}/`,
				})
				.reply(async (request) => {
					posted.push(
						JSON.parse((await readHttpRequestBody(request)).toString()),
					);
					return {
						statusCode: 200,
						data: JSON.stringify({ id: workerId }),
						responseOptions: {
							headers: { "Content-Type": "application/json" },
						},
					};
				});
		}
		const linked = await provisionWorkers({
			scope: appScope(appId),
			doc,
			server: key.server,
			domain: key.domain,
			locations: [],
			workers: workers.map(({ persona, workerId }) => ({
				personaUuid: persona.uuid,
				username: workerId,
			})),
			adoptPersonaUuids: workers.map(({ persona }) => persona.uuid),
		});
		expect(linked.refusal, JSON.stringify(linked.refusal)).toBeNull();
		expect(posted).toEqual([{}, {}, {}]);
	});
	await materializeCaseStoreSchemas({ appId, blueprint: doc, syncedSeq: seq });
	for (const entry of workers) {
		const { worker, language, region, persona, username } = entry;
		const selectedCaseId = `assigned-grid-visit-${worker}`;
		const caseStore = await withProjectContext(
			projectId,
			actorId,
			persona.uuid,
		);
		for (const [caseId, name] of [
			[selectedCaseId, "Selected clinic"],
			[`another-clinic-${worker}`, "Untouched clinic"],
		]) {
			await caseStore.insert({
				appId,
				row: {
					case_id: caseId,
					case_type: "clinic",
					case_name: name,
					properties: { status_code: "active" },
				},
			});
		}

		const device = webAppsDevice(language);
		const request = {
			app: appId,
			module,
			form,
			run: crypto.randomUUID(),
			entry: crypto.randomUUID(),
			blueprintDigest: await blueprintRevisionDigest(doc),
			persona: persona.uuid,
			bound: [selectedCaseId],
		};
		await withHttpPeer(async (peer) => {
			serveWorkerFixture(
				peer,
				key,
				reading,
				`assigned-grid-${worker}-worker-restore.json`,
				username,
			);
			// The signed restore authenticates the worker by domain, username and
			// linked ID, so opening asks HQ's worker search nothing (693baf92).
			const opened = await readFormOpeningAction(request, device);
			if (opened.kind !== "opening" || !opened.projection.complete)
				throw new Error(
					`Could not open Preview for ${worker}: ${JSON.stringify(opened)}`,
				);
			const cases = restoreOpeningCases(opened.projection.cases);
			const selected = cases.rows.find(
				({ case_id }) => case_id === selectedCaseId,
			);
			if (!selected)
				throw new Error("The signed session lost the selected clinic.");
			const store = createBlueprintDocStore();
			store.getState().load(doc);
			const controller = new EngineController();
			try {
				controller.setDocStore(store);
				controller.setPreviewDevice(device);
				controller.setPreviewIdentity(previewAsPersona(user, persona, doc));
				await controller.activateFormAsync(form, undefined, cases, undefined, {
					appId,
					boundCases: [previewCaseChoiceOf(selected)],
					menuSelections: {},
					openedEntryKey: request.entry,
					heldEntryValues: opened.projection.resolvedEntries,
					openingLookup: restoreOpeningLookup(opened.projection.lookup),
				});
				if (region === null) {
					expect(controller.entryStore.getState()).toMatchObject({
						formUuid: undefined,
						refusal: {
							kind: "data",
							reason: {
								kind: "empty-choice-table",
								fieldUuid: site.uuid,
							},
						},
					});
					return;
				}
				const state = controller.store.getState();
				expect(state[note.uuid].value).toBe(editedNote);
				const choices = state[site.uuid].choices ?? [];
				expect(choices.map(({ label, value }) => [label, value])).toEqual([
					["Riverside", `${region}-clinic-a`],
					["Riverside", `${region}-clinic-b`],
					["Mobile clinic", "shared-mobile"],
				]);
				const secondRiverside = choices[1];
				const answer = choiceWidgetAnswer(
					choices,
					[secondRiverside],
					previewPlatformRules("web-apps").choiceWidgetsCanBindByLabel &&
						webChoiceWidgetUsesLabels(site),
				);
				expect(answer).toBe(`${region}-clinic-a`);
				expect(await controller.setValueAtAsync("/data/site", answer)).toBe(
					true,
				);
				const ready = await controller.computeSubmissionMutationAsync(
					{ caseIds: [selectedCaseId] },
					request.entry,
				);
				if (!ready)
					throw new Error("The selected clinic visit could not be submitted.");
				const submitted = await submitFormAction(
					{
						...ready.mutation,
						formOpening: {
							run: request.run,
							module,
							evidence: opened.evidence,
						},
					},
					appId,
					request.blueprintDigest,
					undefined,
					persona.uuid,
					undefined,
					device,
				);
				expect(submitted).toMatchObject({ kind: "followup" });
			} finally {
				controller.dispose();
				await controller.awaitSettled();
			}
		});
	}
	const saved = await h.pool().query(
		`SELECT case_id, properties ->> 'last_clinic' AS clinic FROM cases
		 WHERE app_id=$1 AND project_id=$2 AND case_type='clinic' ORDER BY case_id`,
		[appId, projectId],
	);
	expect(saved.rows).toEqual([
		{ case_id: "another-clinic-east", clinic: null },
		{ case_id: "another-clinic-unassigned", clinic: null },
		{ case_id: "another-clinic-west", clinic: null },
		{ case_id: "assigned-grid-visit-east", clinic: "east-clinic-a" },
		{ case_id: "assigned-grid-visit-unassigned", clinic: null },
		{ case_id: "assigned-grid-visit-west", clinic: "west-clinic-a" },
	]);

	const source = body(reading.source);
	const media: Omit<PeerMediaFile, "md5">[] = (projectData.media ?? []).map(
		(file) => ({
			id: file.multimediaId,
			mediaClass: "CommCareImage",
			contentType: "image/png",
			bytes: Buffer.from(file.base64 ?? "", "base64"),
		}),
	);
	const [fixture] = fixtureTables(reading);
	expect(fixture.tag).toBe("visit_sites");
	const table: PeerTable = {
		...fixture,
		rows: fixture.rows.map((row) => {
			const answer = projectData.fixtureDetails?.[row.id];
			if (!answer) throw new Error(`Missing native lookup row ${row.id}.`);
			const detail = body(answer) as {
				item_attributes: Record<string, string>;
				fields: Record<
					string,
					{
						field_list: {
							field_value: string;
							properties: Record<string, string>;
						}[];
					}
				>;
			};
			return {
				...row,
				itemAttributes: detail.item_attributes,
				fields: Object.fromEntries(
					Object.entries(detail.fields).map(([name, { field_list }]) => [
						name,
						field_list.map(({ field_value, properties }) => ({
							value: field_value,
							properties,
						})),
					]),
				),
			};
		}),
	};
	const publisherPeer = targetPeer(key.domain, remoteAppId, publisherUsername);
	await withTargetPeer(publisherPeer, async (peer) => {
		peer.holdTables([table]);
		peer.holdSource(source, media);
		const answer = peer.answer.bind(peer);
		let eastReads = 0;
		let changeFixtureDuringPublish = true;
		const removedRow =
			'<visit_sites business_key="east-clinic-b"><code>east-clinic-b</code><name>Riverside</name></visit_sites>';
		const roster = (objects: Record<string, unknown>[]) => ({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				meta: {
					offset: 0,
					limit: 100,
					total_count: objects.length,
					next: null,
				},
				objects,
			}),
		});
		vi.spyOn(peer, "answer").mockImplementation(async (request) => {
			const url = new URL(request.path, "http://peer.invalid");
			if (
				request.method === "GET" &&
				url.pathname === `/a/${key.domain}/api/domain_usernames/v1/`
			)
				return roster([
					...workers.map(({ workerId, username }) => ({
						user_id: workerId,
						user_name: username.split("@")[0],
					})),
					{ user_id: "editor-on-hq", user_name: publisherUsername },
				]);
			if (url.pathname.startsWith(`/a/${key.domain}/api/user/v1/`))
				return {
					status: 400,
					contentType: "application/json",
					body: JSON.stringify({
						error: "The worker has an empty email attribute.",
					}),
				};
			if (
				request.method === "GET" &&
				url.pathname === `/a/${key.domain}/api/web-user/v1/`
			)
				return roster([]);
			if (
				request.method === "GET" &&
				url.pathname === `/a/${key.domain}/phone/restore/`
			) {
				const worker = workers.find(
					({ username }) => username === url.searchParams.get("as"),
				);
				if (worker) {
					expect(url.searchParams.get("overwrite_cache")).toBe("true");
					const retained = retainedWorkerRestore(
						`assigned-grid-${worker.worker}-worker-restore.json`,
					);
					const changed =
						worker.worker === "east" &&
						++eastReads === 2 &&
						changeFixtureDuringPublish;
					const xml = retained.body ?? "";
					if (changed) expect(xml).toContain(removedRow);
					return {
						status: retained.status,
						contentType: "application/xml",
						body: changed ? xml.replace(removedRow, "") : xml,
					};
				}
			}
			return answer(request);
		});
		const refused = await publish(appId, origin);
		expect(refused, JSON.stringify(refused.refusal)).toMatchObject({
			landed: false,
			refusal: {
				phase: "resources",
				failure: { code: "hq_resource_state_unknown" },
			},
		});
		expect(
			peer.requests.some(({ body }) =>
				body.includes(Buffer.from('name="app_file"')),
			),
		).toBe(false);
		expect(eastReads).toBe(2);
		changeFixtureDuringPublish = false;
		const result = await publish(appId, origin);
		if (!result.landed) throw new Error(JSON.stringify(result.refusal));
		expect(result.hqAppAction).toBe("updated");
		const payload = await publishedApplication(peer, remoteAppId);
		expect(payload).toEqual(
			JSON.parse(
				readFileSync(
					"proof/hq-reads/worker-choice-journeys/assigned-grid-nova-publish.json",
					"utf8",
				),
			),
		);
		// HQ’s source download renumbers forms. The application resource gives the live IDs.
		const original = identities(body(reading.application));
		expect(identities(payload)).toEqual(original);
		expect(payload).toMatchObject({
			langs: ["en", "fra"],
			use_grid_menus: true,
			grid_form_menus: "all",
		});
		const attachments = Object.values(
			payload._attachments as Record<string, string>,
		);
		const xml = attachments.find((file) => file.includes(original.xmlns));
		expect(xml).toContain(editedNote);
		expect(xml).toContain("Notes de visite");
		expect(xml).toContain("Visit notes");
		expect(xml).toContain("item-list:visit_sites");
		expect(peer.snapshot().tables).toEqual([table]);
		expect(
			new Set(
				peer.requests.flatMap(({ path }) => {
					const url = new URL(path, "http://peer.invalid");
					return url.pathname.endsWith("/phone/restore/")
						? [url.searchParams.get("as")]
						: [];
				}),
			),
		).toEqual(new Set(workers.map(({ username }) => username)));
		expect(peer.unexpected).toEqual([]);
	});
	const laterCapture = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/assigned-grid-later-hq-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const laterData = laterCapture.projectData;
	if (!laterData)
		throw new Error("The later HQ read needs the same project's resources.");
	const later = {
		...reading,
		source: laterCapture.source,
		application: laterCapture.application,
		currentVersion: laterCapture.currentVersion,
		lookupTables: laterData.lookupTables,
		fixtureRows: laterData.fixtureRows,
		lookupDefinitions: laterData.lookupDefinitions,
	};
	expect(identities(body(later.application))).toEqual(
		identities(body(reading.application)),
	);
	await acceptLaterEdit(
		appId,
		key,
		later,
		/2 questions changed.*1 translation to review.*1 picture or sound changed/,
		(peer) => {
			const installed = new Set(
				projectData.media.map(({ multimediaId }) => multimediaId),
			);
			serveCapturedProjectData(peer, key, {
				...laterData,
				media: laterData.media.filter(
					({ multimediaId }) => !installed.has(multimediaId),
				),
			});
			const serve = answersFrom(peer, key.server);
			const roster = (objects: Record<string, unknown>[]) => ({
				status: 200,
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					meta: {
						offset: 0,
						limit: 100,
						total_count: objects.length,
						next: null,
					},
					objects,
				}),
			});
			const root = `/a/${key.domain}`;
			serve(
				`${root}/api/domain_usernames/v1/?limit=1000`,
				roster([
					...workers.map(({ workerId, username }) => ({
						user_id: workerId,
						user_name: username.split("@")[0],
					})),
					{ user_id: "editor-on-hq", user_name: publisherUsername },
				]),
			);
			serve(`${root}/api/web-user/v1/?limit=100`, roster([]));
			for (const worker of workers) {
				const query = new URLSearchParams({
					overwrite_cache: "true",
					as: worker.username,
				});
				serve(
					`${root}/phone/restore/?${query}`,
					retainedWorkerRestore(
						`assigned-grid-${worker.worker}-worker-restore.json`,
					),
				);
			}
		},
	);
	const refreshed = (await head()).doc;
	expect(refreshed.fields[note.uuid]).toMatchObject({
		label: {
			parts: [
				{
					kind: "text",
					text: "Record the scheduled visit for the linked case",
				},
			],
		},
		default_value: {
			kind: "term",
			term: { kind: "literal", value: editedNote },
		},
	});
	const refreshedSite = refreshed.fields[site.uuid];
	if (refreshedSite.kind !== "single_select")
		throw new Error("The updated HQ source lost the clinic choice question.");
	expect(refreshedSite.optionsSource).toEqual(site.optionsSource);
	expect(refreshedSite.label_media?.image).toBe(site.label_media?.image);
	const newPhoto = laterData.media.find(({ path }) =>
		path.endsWith("/form-clinic-new-fra.png"),
	);
	if (!newPhoto?.base64)
		throw new Error("The pinned HQ read did not include the new French photo.");
	const photo = await h
		.pool()
		.query(
			"SELECT content_hash FROM media_assets WHERE project_id=$1 AND id=$2",
			[projectId, refreshedSite.label_media?.mediaByLanguage?.fra.image],
		);
	expect(photo.rows).toEqual([
		{
			content_hash: createHash("sha256")
				.update(Buffer.from(newPhoto.base64, "base64"))
				.digest("hex"),
		},
	]);
});
