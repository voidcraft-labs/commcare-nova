import { publishFromSession as publishAppToHq } from "@/lib/deployment/__tests__/publishWithGrant";
/**
 * Use the table from CommCare HQ and Create a separate table, through their
 * services and the publish that leads to them, over real Postgres and a peer
 * standing in for CommCare HQ (`managedFixtures.ts`).
 *
 * Use the table from CommCare HQ turns a table made in Nova, which a publish
 * put in a project space, into Nova's copy of the table there: a publish puts
 * it there first, CommCare HQ's table changes, the publish stops and names
 * the action, and the next publish leaves the table as it is. Create a
 * separate table makes a new table from what one holds and rebinds the apps
 * chosen, the old table and the other app staying as they were.
 */

import { createHash } from "node:crypto";
import { sql } from "kysely";
import { v7 } from "uuid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { decrypt } from "@/lib/commcare/encryption";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { loadApp, repairLookupReferenceEdges } from "@/lib/db/apps";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { tableLookup } from "@/lib/domain/expression/builders";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import { makeTranslationUnitId } from "@/lib/domain/localization";
import {
	type LookupColumnId,
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import type { ProseTemplate } from "@/lib/domain/prose";
import {
	translationIsOutOfDate,
	translationUnitsById,
} from "@/lib/domain/translationUnits";
import { asUuid } from "@/lib/domain/uuid";
import { applyLookupAuthoringBatchInTransaction } from "@/lib/lookup/authoringBatch";
import {
	applyLookupValueEditInTransaction,
	readLookupValueInTransaction,
} from "@/lib/lookup/largeValues/service";
import {
	getLookupManifest,
	getLookupTable,
	getLookupTableWindow,
	readLookupFixtureDataInTransaction,
	updateLookupRow,
} from "@/lib/lookup/service";
import type { LookupScope } from "@/lib/lookup/types";
import { authorizeLookupWriteInTransaction } from "@/lib/lookup/writerTransaction";
import {
	MANAGEMENT_NEEDS_ADMIN,
	MANAGEMENT_REVIEW_MOVED,
	REFRESH_NEEDS_EDITOR,
	SEPARATE_TABLE_INDEXES,
	SEPARATE_TABLE_NO_ROOM,
	SEPARATE_TABLE_ROWS_UNAVAILABLE,
	takeHqTableBody,
	USE_HQ_TABLE_NO_SOURCE,
	USE_HQ_TABLE_OFFERED,
} from "@/lib/publish/managedData";
import { PLAN_FEATURE_IDS } from "@/lib/publish/planFeatures";
import { sharedVisitsBlueprint } from "@/proof/targeted/documents/sharedVisitEntries";
import {
	readHqTableSourcesView,
	reviewUseHqTable,
	takeHqTableForLookupTable,
} from "../managedData";
import { reviewSeparateTable, separateLookupTable } from "../separateTable";
import type { PublishOutcome } from "../service";
import type { DeploymentConfirmationKey } from "../types";
import {
	acceptImport,
	connect,
	hqSaves,
	type ManagedCopy,
	makeManagedCopy,
	publishRequests,
	readerOf,
	rowsPath,
	type ServedTable,
	serveRows,
	serveSource,
	serveTableList,
	tablesPath,
	takeWorkbook,
	withManagedPeer,
} from "./managedFixtures";
import { reloadHeadFor } from "./publishFixtures";

vi.mock("@/lib/commcare/encryption", () => ({ decrypt: vi.fn() }));
beforeEach(() => {
	hqSaves.reset();
	vi.mocked(decrypt).mockReset();
	vi.mocked(decrypt).mockResolvedValue("fixture-key");
});

/* Four connections: a separation, the app-bound writer it waits for, and the
 * test's own read of who is waiting, at once. */
const h = setupAppStateTestDb("table_sources_", {
	authSchema: "migrated",
	poolMax: 4,
});
const APP = "visits-app";
const OTHER_APP = "stock-app";
const PROJECT = "program";
const PUBLISHER = "publisher";
const ADMIN = "admin";
const DOMAIN = "clinic";
const TARGET = { server: "india", domain: DOMAIN } as const;
const EDITOR_LOOKUP: LookupScope = {
	projectId: PROJECT,
	actorId: PUBLISHER,
	role: "editor",
};
const ADMIN_LOOKUP: LookupScope = {
	projectId: PROJECT,
	actorId: ADMIN,
	role: "admin",
};

const facilities: ServedTable = {
	id: "a".repeat(32),
	tag: "facilities",
	fields: ["code", "name"],
	rows: [
		{ code: "001", name: "North" },
		{ code: "002", name: "South" },
	],
};

const CONFIRM_ALL: readonly DeploymentConfirmationKey[] = [
	...PLAN_FEATURE_IDS.map((subject) => ({
		kind: "plan-feature" as const,
		subject,
	})),
	{ kind: "flat-location-fixture" },
	{ kind: "connect-forwarder" },
	{ kind: "form-entry-sync-off" },
];

async function members(): Promise<void> {
	await h.seedProjectMember(PUBLISHER, PROJECT, "editor");
	await h.seedProjectMember(ADMIN, PROJECT, "admin");
	await connect(h, PUBLISHER, "india", [DOMAIN]);
	await connect(h, ADMIN, "india", [DOMAIN, "north"]);
}

/** A table made in Nova with `served`'s columns and rows, every column text. */
async function makeNovaTable(served: ServedTable): Promise<ManagedCopy> {
	const receipt = await h.withTransaction(async (tx) =>
		applyLookupAuthoringBatchInTransaction(
			tx,
			await authorizeLookupWriteInTransaction(tx, EDITOR_LOOKUP, "edit"),
			{
				createTables: [
					{
						key: "table",
						name: served.tag,
						tag: served.tag,
						columns: served.fields.map((field) => ({
							key: field,
							wireName: field,
							label: field,
							dataType: "text" as const,
						})),
						rows: served.rows.map((row, index) => ({
							key: `row-${index}`,
							cells: served.fields.map((field) => ({
								columnKey: field,
								value: row[field] ?? "",
							})),
						})),
					},
				],
			},
		),
	);
	const [table] = receipt.tables;
	if (table === undefined) throw new Error("The batch made no table.");
	return {
		tableId: lookupTableIdSchema.parse(table.tableId),
		columns: Object.fromEntries(
			table.columnIds.map(({ key, id }) => [
				key,
				lookupColumnIdSchema.parse(id),
			]),
		) as Record<string, LookupColumnId>,
	};
}

async function seedReader(
	doc: BlueprintDoc,
	id: string,
): Promise<BlueprintDoc> {
	await h.seedAppWithBlueprint(doc, {
		id,
		owner: PUBLISHER,
		projectId: PROJECT,
	});
	await repairLookupReferenceEdges(id);
	return doc;
}

function publish(doc: BlueprintDoc, appId = APP): Promise<PublishOutcome> {
	return publishAppToHq({
		requireHqImport: null,
		scope: {
			appId,
			projectId: PROJECT,
			actorUserId: PUBLISHER,
			role: "editor",
		},
		...TARGET,
		doc,
		compiledAtSeq: 0,
		reloadHead: reloadHeadFor(appId, PUBLISHER),
		appName: doc.appName,
		confirm: CONFIRM_ALL,
	});
}

function refusal(outcome: PublishOutcome) {
	if (outcome.landed) throw new Error("Expected the publish to stop");
	return outcome.refusal;
}

/** The answers a first publish gets that creates `table` in the target from Nova's table. */
function createPushingTable(
	peer: Parameters<typeof acceptImport>[0],
	table: ServedTable,
): void {
	serveTableList(peer, DOMAIN, []);
	acceptImport(peer, DOMAIN, 201);
	serveSource(peer, DOMAIN, "source-shell");
	takeWorkbook(peer, DOMAIN);
	serveTableList(peer, DOMAIN, [table]);
	serveRows(peer, DOMAIN, table);
	serveSource(peer, DOMAIN, "source-shell");
	acceptImport(peer, DOMAIN, 200);
	serveSource(peer, DOMAIN, "source-after-create-then-update");
}

async function liveMappings() {
	return h
		.db()
		.selectFrom("app_deployment_resources")
		.select(["nova_resource_id", "remote_id", "superseded_at"])
		.where("kind", "=", "lookup-table")
		.execute();
}

const moved: ServedTable = {
	...facilities,
	rows: [{ code: "001", name: "North (renamed in HQ)" }],
};

/** A Nova table an app reads, published to the target once. */
async function published(): Promise<{ doc: BlueprintDoc; table: ManagedCopy }> {
	await members();
	const table = await makeNovaTable(facilities);
	const doc = await seedReader(readerOf([table]), APP);
	await withManagedPeer(async (peer) => {
		createPushingTable(peer, facilities);
		const outcome = await publish(doc);
		expect(outcome.landed, JSON.stringify(outcome)).toBe(true);
	});
	return { doc, table };
}

describe("Use the table from CommCare HQ", () => {
	it("is named by the publish that met a change made in CommCare HQ, takes that table, and the next publish leaves it as it is", async () => {
		const { doc, table } = await published();
		expect(await liveMappings()).toEqual([
			{
				nova_resource_id: table.tableId,
				remote_id: facilities.id,
				superseded_at: null,
			},
		]);

		await withManagedPeer(async (peer) => {
			serveSource(peer, DOMAIN, "source-after-create-then-update");
			serveTableList(peer, DOMAIN, [moved]);
			serveRows(peer, DOMAIN, moved);
			const stopped = refusal(await publish(doc));
			expect(stopped.failure.code).toBe("hq_changed");
			expect(stopped.remoteChanges[0]?.parts.at(-1)).toBe(USE_HQ_TABLE_OFFERED);
		});

		const view = await readHqTableSourcesView(EDITOR_LOOKUP, table.tableId);
		expect(view?.sources).toEqual([
			expect.objectContaining({
				server: "india",
				domain: DOMAIN,
				remoteId: facilities.id,
				appIds: [APP],
				connected: true,
			}),
		]);

		const review = await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [moved]);
			serveRows(peer, DOMAIN, moved);
			return reviewUseHqTable(ADMIN_LOOKUP, table.tableId, TARGET);
		});
		if (!review.ok) throw new Error(review.message);
		expect(review.review.lines[0]).toBe(takeHqTableBody(DOMAIN));
		expect(review.review.lines).toContain(
			"The table there has 1 row, and Nova's has 2.",
		);

		const outcome = await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [moved]);
			serveRows(peer, DOMAIN, moved);
			return takeHqTableForLookupTable(
				ADMIN_LOOKUP,
				table.tableId,
				TARGET,
				review.review.reviewDigest,
			);
		});
		expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
		const copy = await getLookupTable(EDITOR_LOOKUP, table.tableId);
		expect(copy.hq).toMatchObject({
			managedBy: "commcare-hq",
			server: "india",
			domain: DOMAIN,
		});
		expect(copy.rows.map((row) => Object.values(row.values))).toEqual([
			["001", "North (renamed in HQ)"],
		]);

		/* The table keeps its id, so the app is unchanged, and the target now
		 * manages it: the publish reads it, sends no workbook, and supersedes
		 * the mapping it no longer pushes. */
		await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [moved]);
			serveRows(peer, DOMAIN, moved);
			serveSource(peer, DOMAIN, "source-after-create-then-update");
			acceptImport(peer, DOMAIN, 200);
			serveSource(peer, DOMAIN, "source-after-create-then-update");
			const outcome = await publish(doc);
			expect(outcome.landed, JSON.stringify(outcome)).toBe(true);
			expect(
				publishRequests(peer).filter((line) => line.includes("fixapi")),
			).toEqual([]);
		});
		const [mapping] = await liveMappings();
		expect(mapping?.superseded_at).not.toBeNull();
	});

	it("is an admin's to choose, and changes nothing where the table moved after the review", async () => {
		const { table } = await published();
		await withManagedPeer(async (peer) => {
			expect(
				await reviewUseHqTable(EDITOR_LOOKUP, table.tableId, TARGET),
			).toEqual({
				ok: false,
				reason: "not-permitted",
				message: MANAGEMENT_NEEDS_ADMIN,
			});
			expect(publishRequests(peer)).toEqual([]);
		});
		const review = await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [moved]);
			serveRows(peer, DOMAIN, moved);
			return reviewUseHqTable(ADMIN_LOOKUP, table.tableId, TARGET);
		});
		if (!review.ok) throw new Error(review.message);
		const before = await getLookupTable(EDITOR_LOOKUP, table.tableId);
		const [row] = before.rows;
		if (row === undefined) throw new Error("No row to edit.");
		const code = table.columns.code;
		const name = table.columns.name;
		if (code === undefined || name === undefined)
			throw new Error("The table has no code and name.");
		await updateLookupRow(EDITOR_LOOKUP, {
			tableId: table.tableId,
			rowId: row.id,
			expectedTableRevision: before.tableRevision,
			values: { [code]: "001", [name]: "North (edited in Nova)" },
		});
		const outcome = await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [moved]);
			serveRows(peer, DOMAIN, moved);
			return takeHqTableForLookupTable(
				ADMIN_LOOKUP,
				table.tableId,
				TARGET,
				review.review.reviewDigest,
			);
		});
		expect(outcome).toEqual({
			ok: false,
			reason: "review-moved",
			message: MANAGEMENT_REVIEW_MOVED,
		});
		expect((await getLookupTable(EDITOR_LOOKUP, table.tableId)).hq).toBe(
			undefined,
		);
	});

	it("names no source where no publish holds the table, and none for a table that came from CommCare HQ", async () => {
		await members();
		const table = await makeNovaTable(facilities);
		await seedReader(readerOf([table]), APP);
		expect(
			(await readHqTableSourcesView(EDITOR_LOOKUP, table.tableId))?.sources,
		).toEqual([]);
		expect(await reviewUseHqTable(ADMIN_LOOKUP, table.tableId, TARGET)).toEqual(
			{
				ok: false,
				reason: "not-found",
				message: USE_HQ_TABLE_NO_SOURCE,
			},
		);
		const copy = await makeManagedCopy(
			h,
			EDITOR_LOOKUP,
			{ ...facilities, tag: "districts" },
			{ server: "india", domain: "north" },
		);
		expect(await readHqTableSourcesView(EDITOR_LOOKUP, copy.tableId)).toBe(
			null,
		);
	});
});

describe("Create a separate table", () => {
	/** Two apps reading Nova's copy of a table `north` manages, whose indexes CommCare HQ never showed. */
	async function shared(): Promise<{
		copy: ManagedCopy;
		visits: BlueprintDoc;
	}> {
		await members();
		const copy = await makeManagedCopy(h, EDITOR_LOOKUP, facilities, {
			server: "india",
			domain: "north",
		});
		const visits = await seedReader(readerOf([copy]), APP);
		await seedReader(readerOf([copy], "Stock counts"), OTHER_APP);
		return { copy, visits };
	}

	it("makes a Nova table from the copy, rebinds the chosen app only, and that app's publish sends the new table", async () => {
		const { copy, visits } = await shared();
		await withManagedPeer(async (peer) => {
			const stopped = refusal(await publish(visits));
			expect(stopped.failure.code).toBe("app_not_ready");
			expect(stopped.failure.details).toEqual([
				"“facilities” needs a verified data source for this destination. You can prepare its table in the project space, or create a separate table on its page in Project data.",
			]);
			expect(publishRequests(peer)).toEqual([]);
		});

		const review = await reviewSeparateTable(EDITOR_LOOKUP, copy.tableId);
		if (!review.ok) throw new Error(review.message);
		expect(review.review.lines).toContain(SEPARATE_TABLE_INDEXES);
		expect(review.review.suggested).toEqual({
			name: "facilities 2",
			tag: "facilities_2",
		});
		expect(review.review.apps.map((app) => app.appId).sort()).toEqual(
			[APP, OTHER_APP].sort(),
		);

		const outcome = await separateLookupTable(EDITOR_LOOKUP, copy.tableId, {
			name: "Clinic facilities",
			tag: "clinic_facilities",
			appIds: [APP],
			reviewDigest: review.review.reviewDigest,
		});
		if (!outcome.ok) throw new Error(outcome.message);
		const newTableId = lookupTableIdSchema.parse(outcome.table.id);

		const made = await getLookupTable(EDITOR_LOOKUP, newTableId);
		expect(made).toMatchObject({
			name: "Clinic facilities",
			tag: "clinic_facilities",
		});
		expect(made.hq).toBe(undefined);
		expect(
			made.columns.map((column) => [column.wireName, column.index]),
		).toEqual([
			["code", undefined],
			["name", undefined],
		]);
		expect(made.rows.map((row) => Object.values(row.values))).toEqual([
			["001", "North"],
			["002", "South"],
		]);

		const rebound = await loadApp(APP);
		const kept = await loadApp(OTHER_APP);
		if (rebound === null || kept === null) throw new Error("An app is gone.");
		const targets = (doc: typeof rebound.blueprint) =>
			extractLookupReferenceTargets(hydratePersistedBlueprint(doc)).tableIds;
		expect(targets(rebound.blueprint)).toEqual([newTableId]);
		expect(targets(kept.blueprint)).toEqual([copy.tableId]);
		const edges = await sql<{ app_id: string; table_id: string }>`
			SELECT app_id, table_id FROM lookup_table_references ORDER BY app_id`.execute(
			h.db(),
		);
		expect(edges.rows).toEqual([
			{ app_id: OTHER_APP, table_id: copy.tableId },
			{ app_id: APP, table_id: newTableId },
		]);
		/* The old copy is as it was: same origin, same revisions. */
		expect(
			(await getLookupTable(EDITOR_LOOKUP, copy.tableId)).hq,
		).toMatchObject({
			managedBy: "commcare-hq",
			domain: "north",
		});

		const separate: ServedTable = {
			...facilities,
			id: "b".repeat(32),
			tag: "clinic_facilities",
		};
		await withManagedPeer(async (peer) => {
			createPushingTable(peer, separate);
			const landed = await publishAppToHq({
				requireHqImport: null,
				scope: {
					appId: APP,
					projectId: PROJECT,
					actorUserId: PUBLISHER,
					role: "editor",
				},
				...TARGET,
				doc: hydratePersistedBlueprint(rebound.blueprint),
				compiledAtSeq: rebound.mutation_seq,
				reloadHead: reloadHeadFor(APP, PUBLISHER),
				appName: rebound.blueprint.appName,
				confirm: CONFIRM_ALL,
			});
			expect(landed.landed, JSON.stringify(landed)).toBe(true);
			expect(publishRequests(peer)).toContain(
				`GET ${rowsPath(DOMAIN, separate)}`,
			);
			expect(publishRequests(peer)).toContain(`GET ${tablesPath(DOMAIN)}`);
		});
	});

	it("waits for an app-bound writer that holds a chosen app before taking Project state, so both finish", {
		timeout: 60_000,
	}, async () => {
		const { copy } = await shared();
		const review = await reviewSeparateTable(EDITOR_LOOKUP, copy.tableId);
		if (!review.ok) throw new Error(review.message);
		/* An app-bound lookup writer: the app row first, then Project state
		 * (lib/lookup/CLAUDE.md § Valid writes). The table's copy has already
		 * written the Project's lookup state row. */
		let holding!: () => void;
		const held = new Promise<void>((resolve) => {
			holding = resolve;
		});
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const writer = h
			.db()
			.transaction()
			.execute(async (tx) => {
				await sql`SELECT id FROM apps WHERE id=${APP} FOR UPDATE`.execute(tx);
				holding();
				await released;
				/* NOWAIT: a separation holding Project state while it waits for
				 * this app would make this a deadlock, which Postgres breaks only
				 * after a second and a retry hides; here it fails at once. */
				const state =
					await sql`SELECT revision FROM lookup_project_state WHERE project_id=${PROJECT} FOR UPDATE NOWAIT`.execute(
						tx,
					);
				expect(state.rows).toHaveLength(1);
			});
		let separating: ReturnType<typeof separateLookupTable> | undefined;
		try {
			await held;
			separating = separateLookupTable(EDITOR_LOOKUP, copy.tableId, {
				name: "Clinic facilities",
				tag: "clinic_facilities",
				appIds: [APP],
				reviewDigest: review.review.reviewDigest,
			});
			/* The separation reads its review and source before its writing
			 * transaction, so its wait on the app row can begin a while later. */
			await vi.waitFor(
				async () => {
					const waiting = await sql<{ count: number }>`
						SELECT count(*)::integer AS count FROM pg_stat_activity
						WHERE datname = current_database() AND wait_event_type = 'Lock'
					`.execute(h.db());
					expect(waiting.rows[0]?.count).toBeGreaterThan(0);
				},
				{ timeout: 20_000, interval: 50 },
			);
			release();
			await writer;
			const outcome = await separating;
			expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
		} finally {
			release();
			await writer.catch(() => undefined);
			await separating?.catch(() => undefined);
		}
	});

	it("changes nothing where another app started reading the table after the review, or for a viewer", async () => {
		const { copy } = await shared();
		const review = await reviewSeparateTable(EDITOR_LOOKUP, copy.tableId);
		if (!review.ok) throw new Error(review.message);
		await seedReader(readerOf([copy], "Referrals"), "referrals-app");
		expect(
			await separateLookupTable(EDITOR_LOOKUP, copy.tableId, {
				name: "Clinic facilities",
				tag: "clinic_facilities",
				appIds: [APP],
				reviewDigest: review.review.reviewDigest,
			}),
		).toEqual({
			ok: false,
			reason: "review-moved",
			message: MANAGEMENT_REVIEW_MOVED,
		});
		expect(
			await separateLookupTable(
				{ ...EDITOR_LOOKUP, role: "viewer" },
				copy.tableId,
				{
					name: "Clinic facilities",
					tag: "clinic_facilities",
					appIds: [APP],
					reviewDigest: review.review.reviewDigest,
				},
			),
		).toEqual({
			ok: false,
			reason: "not-permitted",
			message: REFRESH_NEEDS_EDITOR,
		});
		const tables = await h
			.db()
			.selectFrom("lookup_tables")
			.select("tag")
			.execute();
		expect(tables.map((table) => table.tag)).toEqual(["facilities"]);
		const app = await loadApp(APP);
		if (app === null) throw new Error("The app is gone.");
		expect(
			extractLookupReferenceTargets(hydratePersistedBlueprint(app.blueprint))
				.tableIds,
		).toEqual([copy.tableId]);
	});

	async function separateRichTable(
		audience: "all" | "assigned" | "previously-assigned",
	) {
		const assigned = audience !== "all";
		await members();
		const receipt = await h.withTransaction(async (tx) =>
			applyLookupAuthoringBatchInTransaction(
				tx,
				await authorizeLookupWriteInTransaction(tx, EDITOR_LOOKUP, "edit"),
				{
					createTables: [
						{
							key: "table",
							name: "districts",
							tag: "districts",
							attributes: [{ wireName: "zone", label: "Zone" }],
							columns: [
								{
									key: "code",
									wireName: "code",
									label: "code",
									dataType: "text",
								},
								{
									key: "name",
									wireName: "name",
									label: "name",
									dataType: "text",
								},
								{
									key: "alias",
									wireName: "alias",
									label: "alias",
									dataType: "text",
									repeated: true,
									properties: [{ wireName: "lang", label: "Language" }],
								},
							],
							rows: [
								{
									key: "north",
									cells: [
										{ columnKey: "code", value: "007" },
										{ columnKey: "name", value: " North " },
									],
									content: {
										attributes: { zone: "a" },
										occurrences: {
											alias: [
												{ text: "Nord", properties: { lang: "fra" } },
												{ text: "Nord", properties: { lang: "deu" } },
												{ text: "", properties: {} },
											],
										},
									},
								},
								{
									key: "south",
									cells: [
										{ columnKey: "code", value: "1.50" },
										{ columnKey: "name", value: "South" },
									],
									content: {
										attributes: { zone: "b" },
										occurrences: { alias: [] },
									},
								},
							],
						},
					],
				},
			),
		);
		const [created] = receipt.tables;
		if (created === undefined) throw new Error("The batch made no table.");
		const tableId = lookupTableIdSchema.parse(created.tableId);
		const columns = Object.fromEntries(
			created.columnIds.map(({ key, id }) => [
				key,
				lookupColumnIdSchema.parse(id),
			]),
		) as Record<string, LookupColumnId>;
		const zone = (
			await getLookupTable(EDITOR_LOOKUP, tableId)
		).attributes?.find((member) => member.wireName === "zone")?.id;
		const code = columns.code;
		if (zone === undefined || code === undefined)
			throw new Error("The table has no zone detail or code column.");
		/* The question saves the code and shows the row's zone detail, a
		 * reference by the detail's own id. */
		const reader = buildDoc({
			appName: tableId,
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [
								{
									id: "district",
									kind: "single_select" as const,
									optionsSource: {
										kind: "lookup" as const,
										tableId,
										valueColumnId: code,
										labelColumnId: { attributeId: zone },
									},
								},
							],
						},
					],
				},
			],
		});
		const [northWorker, southWorker] = [asUuid(v7()), asUuid(v7())];
		await seedReader(
			editDoc(reader, (draft) => {
				draft.personas = {
					[northWorker]: { uuid: northWorker, name: "North worker" },
					[southWorker]: { uuid: southWorker, name: "South worker" },
				};
				draft.personaOrder = [northWorker, southWorker];
			}),
			APP,
		);
		if (assigned) {
			const [north] = created.rowIds;
			const revisions = created.revisions;
			if (!north || !revisions)
				throw new Error("Expected the first ordered row");
			const team = asUuid(v7());
			const { projectRevision } = await getLookupManifest(EDITOR_LOOKUP);
			await h.withTransaction(async (tx) => {
				await sql`INSERT INTO worker_groups(project_id,id,name,shares_cases) VALUES (${PROJECT},${team},'North team',false)`.execute(
					tx,
				);
				await sql`INSERT INTO worker_group_members(project_id,group_id,app_id,persona_id) VALUES (${PROJECT},${team},${APP},${northWorker})`.execute(
					tx,
				);
				await applyLookupAuthoringBatchInTransaction(
					tx,
					await authorizeLookupWriteInTransaction(tx, EDITOR_LOOKUP, "edit"),
					{
						updateTables: [
							{
								tableId,
								expectedTableRevision: revisions.tableRevision,
								workerAccess: "assigned",
								reviewed: { projectRevision, readerAppIds: [APP] },
								rowOperations: [
									{
										kind: "assign",
										rowId: north.id,
										assignments: [
											{ kind: "worker", appId: APP, id: northWorker },
											{ kind: "group", id: team },
										],
									},
								],
							},
						],
					},
				);
			});
		}
		const setWorkerAccess = async (
			id: typeof tableId,
			workerAccess: "all" | "assigned",
			readerAppIds: string[],
		) => {
			const { projectRevision } = await getLookupManifest(EDITOR_LOOKUP);
			const table = await getLookupTable(EDITOR_LOOKUP, id);
			await h.withTransaction(async (tx) =>
				applyLookupAuthoringBatchInTransaction(
					tx,
					await authorizeLookupWriteInTransaction(tx, EDITOR_LOOKUP, "edit"),
					{
						updateTables: [
							{
								tableId: id,
								expectedTableRevision: table.tableRevision,
								workerAccess,
								reviewed: { projectRevision, readerAppIds },
							},
						],
					},
				),
			);
		};
		if (audience === "previously-assigned")
			await setWorkerAccess(tableId, "all", [APP]);
		const review = await reviewSeparateTable(EDITOR_LOOKUP, tableId);
		if (!review.ok) throw new Error(review.message);
		expect(review.review.lines).not.toContain(SEPARATE_TABLE_INDEXES);
		const outcome = await separateLookupTable(EDITOR_LOOKUP, tableId, {
			...review.review.suggested,
			appIds: [APP],
			reviewDigest: review.review.reviewDigest,
		});
		if (!outcome.ok) throw new Error(outcome.message);
		const newTableId = lookupTableIdSchema.parse(outcome.table.id);
		if (audience === "previously-assigned") {
			expect(
				(await getLookupTable(EDITOR_LOOKUP, newTableId)).workerAccess,
			).toBeUndefined();
			await setWorkerAccess(tableId, "assigned", []);
			await setWorkerAccess(newTableId, "assigned", [APP]);
		}
		if (assigned) {
			const audiences = await sql<{
				table_id: string;
				row_id: string;
				kind: string;
				principal: string;
			}>`
			SELECT table_id,row_id,kind,principal_id AS principal FROM lookup_row_assignments
			WHERE project_id=${PROJECT} AND table_id IN (${tableId},${newTableId}) ORDER BY table_id,kind
		`.execute(h.db());
			expect(
				audiences.rows.filter((row) => row.table_id === tableId),
			).toHaveLength(2);
			expect(
				audiences.rows
					.filter((row) => row.table_id === newTableId)
					.map((row) => [row.kind, row.principal]),
			).toEqual(
				audiences.rows
					.filter((row) => row.table_id === tableId)
					.map((row) => [row.kind, row.principal]),
			);
			expect(
				audiences.rows
					.filter((row) => row.table_id === newTableId)
					.map((row) => row.row_id),
			).not.toContain(created.rowIds[0].id);
			for (const [personaUuid, count] of [
				[northWorker, 1],
				[southWorker, 0],
			] as const) {
				const fixture = await h.withTransaction((tx) =>
					readLookupFixtureDataInTransaction(
						tx,
						PROJECT,
						[tableId, newTableId],
						{ appId: APP, personaUuid },
					),
				);
				expect(fixture.rowsByTable.get(tableId)).toHaveLength(count);
				expect(fixture.rowsByTable.get(newTableId)).toHaveLength(count);
			}
		}
		/* The same content by name: each row's values, its detail, and every
		 * value of the repeated column in order with its own detail. */
		const named = async (id: string) => {
			const table = await getLookupTable(
				EDITOR_LOOKUP,
				lookupTableIdSchema.parse(id),
			);
			const wire = new Map(table.columns.map((c) => [c.id, c.wireName]));
			const members = new Map<string, string>([
				...(table.attributes ?? []).map((m) => [m.id, m.wireName] as const),
				...table.columns.flatMap((c) =>
					(c.properties ?? []).map((m) => [m.id, m.wireName] as const),
				),
			]);
			const rename = (
				record: Record<string, unknown> | undefined,
			): Record<string, unknown> =>
				Object.fromEntries(
					Object.entries(record ?? {}).map(([k, v]) => [
						wire.get(k as never) ?? members.get(k) ?? k,
						Array.isArray(v)
							? v.map(
									(o: {
										text: string;
										properties: Record<string, string>;
									}) => ({
										text: o.text,
										properties: rename(o.properties),
									}),
								)
							: v,
					]),
				);
			return table.rows.map((row) => ({
				values: rename(row.values),
				attributes: rename(row.attributes),
				occurrences: rename(row.occurrences as never),
			}));
		};
		expect(await named(outcome.table.id)).toEqual(await named(tableId));
		const newZone = (
			await getLookupTable(
				EDITOR_LOOKUP,
				lookupTableIdSchema.parse(outcome.table.id),
			)
		).attributes?.find((member) => member.wireName === "zone")?.id;
		const app = await loadApp(APP);
		if (app === null || newZone === undefined)
			throw new Error("The app or the new zone detail is gone.");
		expect(app.blueprint.appName).toBe(tableId);
		const targets = extractLookupReferenceTargets(
			hydratePersistedBlueprint(app.blueprint),
		);
		expect(targets.tableIds).toEqual([outcome.table.id]);
		expect(targets.memberTargets?.map((target) => target.memberId)).toEqual([
			newZone,
		]);
		expect((await named(outcome.table.id))[0]).toEqual({
			values: { code: "007", name: " North " },
			attributes: { zone: "a" },
			occurrences: {
				alias: [
					{ text: "Nord", properties: { lang: "fra" } },
					{ text: "Nord", properties: { lang: "deu" } },
					{ text: "", properties: {} },
				],
			},
		});
	}

	it.each(["all", "assigned", "previously-assigned"] as const)(
		"carries row details and the worker audience into a separate table (%s)",
		separateRichTable,
	);

	// Appends a 72 KB value in five parts, seeds 5,000 more rows and copies
	// the whole table into a new one: 2.0 to 4.9 s where it finished on a CI
	// shard runner. A slower runner reached Vitest's 5 s default before the
	// work ended, so that is no ceiling. 15 s is about three times the longest
	// finish measured.
	it("copies paged rows and their external values without loading an inline table", async () => {
		await members();
		const source = await makeNovaTable(facilities);
		await seedReader(readerOf([source]), APP);
		const tableId = source.tableId;
		const code = source.columns.code;
		const name = source.columns.name;
		const initial = await getLookupTable(EDITOR_LOOKUP, tableId);
		const [first] = initial.rows;
		const body = Buffer.from("North ".repeat(12_000));
		const operationId = v7();
		const digest = (value: Buffer | string) =>
			createHash("sha256").update(value).digest("hex");
		const edit = (
			change: Parameters<typeof applyLookupValueEditInTransaction>[2],
		) =>
			h.withTransaction(async (tx) =>
				applyLookupValueEditInTransaction(
					tx,
					await authorizeLookupWriteInTransaction(tx, EDITOR_LOOKUP, "edit"),
					change,
					"separate-table-paged",
				),
			);
		await edit({
			kind: "begin",
			tableId,
			rowId: first.id,
			slot: { kind: "cell", columnId: name },
			expectedTableRevision: initial.tableRevision,
			operationId,
			baseDigest: digest("North"),
			startByte: 0,
			endByte: 5,
			replacementBytes: body.length,
			replacementDigest: digest(body),
		});
		for (let offset = 0; offset < body.length; offset += 16_000)
			await edit({
				kind: "append",
				tableId,
				operationId,
				offset,
				base64: body.subarray(offset, offset + 16_000).toString("base64"),
			});
		await edit({ kind: "finish", tableId, operationId });
		// Seed a current table larger than one inline edit without benchmarking
		// the separate, already-tested batch authoring boundary here.
		await h.withTransaction(async (tx) => {
			await sql`INSERT INTO lookup_rows(project_id,table_id,order_key,"values",created_by,updated_by)
				SELECT ${PROJECT},${tableId},'zz'||lpad(to_hex(n),8,'0')||'1',jsonb_build_object(${code}::text,n::text,${name}::text,''),
					${EDITOR_LOOKUP.actorId},${EDITOR_LOOKUP.actorId}
				FROM generate_series(1,5000) n`.execute(tx);
			await sql`UPDATE lookup_tables SET row_count=5002,data_bytes=(
				SELECT sum(value_bytes+external_bytes) FROM lookup_rows WHERE project_id=${PROJECT} AND table_id=${tableId}
			) WHERE project_id=${PROJECT} AND id=${tableId}`.execute(tx);
		});
		await expect(getLookupTable(EDITOR_LOOKUP, tableId)).rejects.toMatchObject({
			code: "storage_limit",
		});
		const review = await reviewSeparateTable(EDITOR_LOOKUP, tableId);
		if (!review.ok) throw new Error(review.message);
		const copied = await separateLookupTable(EDITOR_LOOKUP, tableId, {
			...review.review.suggested,
			appIds: [APP],
			reviewDigest: review.review.reviewDigest,
		});
		if (!copied.ok) throw new Error(copied.message);
		const newId = lookupTableIdSchema.parse(copied.table.id);
		const [before, after] = await Promise.all(
			[tableId, newId].map((id) => getLookupTableWindow(EDITOR_LOOKUP, id)),
		);
		expect(after.rowCount).toBe(5002);
		expect(after.dataBytes).toBe(before.dataBytes);
		expect(after.rows[0].id).not.toBe(before.rows[0].id);
		const newName = after.columns.find(({ wireName }) => wireName === "name");
		if (!newName) throw new Error("Expected the copied Name column");
		const external = await h.withTransaction((tx) =>
			readLookupValueInTransaction(tx, EDITOR_LOOKUP, {
				tableId: newId,
				rowId: after.rows[0].id,
				slot: { kind: "cell", columnId: newName.id },
				expectedTableRevision: after.tableRevision,
			}),
		);
		expect(external).toMatchObject({
			totalBytes: body.length,
			valueDigest: digest(body),
		});
		const last = await sql<{
			value: string;
		}>`SELECT "values"->>${after.columns[0].id} AS value
			FROM lookup_rows WHERE project_id=${PROJECT} AND table_id=${newId} ORDER BY order_key DESC,id DESC LIMIT 1`.execute(
			h.db(),
		);
		expect(last.rows[0].value).toBe("5000");
	}, 15_000);

	it("copies a definition wider than one authoring change under a vacant, valid tag", async () => {
		await members();
		const tag = "t".repeat(32);
		const narrow = await makeNovaTable({
			...facilities,
			tag,
			fields: [
				"code",
				"name",
				...Array.from({ length: 248 }, (_, i) => `field_${i}`),
			],
			rows: [],
		});
		const { tableId } = narrow;
		const original = await getLookupTable(EDITOR_LOOKUP, tableId);
		await h.withTransaction(async (tx) =>
			applyLookupAuthoringBatchInTransaction(
				tx,
				await authorizeLookupWriteInTransaction(tx, EDITOR_LOOKUP, "edit"),
				{
					updateTables: [
						{
							tableId,
							expectedTableRevision: original.tableRevision,
							columnOperations: [
								{
									kind: "add",
									key: "last",
									column: {
										wireName: "last",
										label: "Last",
										dataType: "text",
										indexed: true,
									},
								},
							],
						},
					],
				},
			),
		);
		await seedReader(readerOf([narrow]), APP);
		const review = await reviewSeparateTable(EDITOR_LOOKUP, tableId);
		if (!review.ok) throw new Error(review.message);
		expect(review.review.suggested.tag).toBe(`${"t".repeat(30)}_2`);
		const copy = await separateLookupTable(EDITOR_LOOKUP, tableId, {
			...review.review.suggested,
			appIds: [APP],
			reviewDigest: review.review.reviewDigest,
		});
		if (!copy.ok) throw new Error(copy.message);
		const after = await getLookupTable(
			EDITOR_LOOKUP,
			lookupTableIdSchema.parse(copy.table.id),
		);
		expect(after.columns.map(({ wireName }) => wireName)).toEqual([
			...original.columns.map(({ wireName }) => wireName),
			"last",
		]);
		expect(after.columns.at(-1)?.index).toBe("indexed");
	});

	it("keeps reviewed translated lookup prose current on the separate table", async () => {
		await members();
		const source = await makeNovaTable(facilities);
		const reader = readerOf([source]);
		const field = Object.values(reader.fields).find(
			(field) => field.kind === "single_select",
		);
		if (!field) throw new Error("The app has no lookup question");
		const unitId = makeTranslationUnitId("field", field.uuid, "label");
		const wording = (text: string): ProseTemplate => ({
			parts: [
				{ kind: "text", text },
				{
					kind: "value",
					expression: tableLookup(source.tableId, source.columns.name, {
						kind: "match-all",
					}),
				},
			],
		});
		const labelled = editDoc(reader, (doc) => {
			const question = doc.fields[field.uuid];
			if (question.kind !== "single_select")
				throw new Error("The app has no lookup question");
			question.label = wording("Selected facility: ");
		});
		const unit = translationUnitsById(labelled).get(unitId);
		if (!unit) throw new Error("The question has no label");
		const doc = editDoc(labelled, (doc) => {
			doc.localization = {
				sourceLanguage: "eng",
				defaultLanguage: "eng",
				languageOrder: ["eng", "fra"],
				wireCodes: { eng: "en", fra: "fr" },
				translations: {
					fra: {
						[unitId]: {
							value: wording("Établissement : "),
							sourceFingerprint: unit.sourceFingerprint,
							origin: "human",
							review: "reviewed",
							translatedFrom: "eng",
						},
					},
				},
			};
		});
		await seedReader(doc, APP);
		const review = await reviewSeparateTable(EDITOR_LOOKUP, source.tableId);
		if (!review.ok) throw new Error(review.message);
		const copy = await separateLookupTable(EDITOR_LOOKUP, source.tableId, {
			...review.review.suggested,
			appIds: [APP],
			reviewDigest: review.review.reviewDigest,
		});
		if (!copy.ok) throw new Error(copy.message);
		const app = await loadApp(APP);
		if (!app) throw new Error("The chosen app is unavailable");
		const saved = hydratePersistedBlueprint(app.blueprint);
		const after = translationUnitsById(saved).get(unitId);
		const translation = saved.localization?.translations.fra?.[unitId];
		if (!after || !translation)
			throw new Error("The saved wording is unavailable");
		expect(translationIsOutOfDate(translation, after, "fra")).toBe(false);
		expect(translation.value).toMatchObject({
			parts: [
				{ kind: "text", text: "Établissement : " },
				{ kind: "value", expression: { tableId: copy.table.id } },
			],
		});
		expect(extractLookupReferenceTargets(saved).tableIds).toEqual([
			copy.table.id,
		]);
	});

	it("copies all managed row attributes and repeated properties across an authoring request boundary", async () => {
		await members();
		const attributes = Array.from({ length: 251 }, (_, i) => `attribute_${i}`);
		const properties = Array.from({ length: 251 }, (_, i) => `property_${i}`);
		const source = await makeManagedCopy(
			h,
			EDITOR_LOOKUP,
			{
				...facilities,
				fields: ["code", "name", "aliases"],
				rows: [],
				itemAttributes: attributes,
				fieldProperties: { aliases: properties },
			},
			TARGET,
		);
		await seedReader(readerOf([source]), APP);
		const before = await getLookupTable(EDITOR_LOOKUP, source.tableId);
		expect(before.attributes?.map(({ wireName }) => wireName)).toEqual(
			attributes,
		);
		expect(
			before.columns
				.find(({ wireName }) => wireName === "aliases")
				?.properties?.map(({ wireName }) => wireName),
		).toEqual(properties);
		const review = await reviewSeparateTable(EDITOR_LOOKUP, source.tableId);
		if (!review.ok) throw new Error(review.message);
		const copy = await separateLookupTable(EDITOR_LOOKUP, source.tableId, {
			...review.review.suggested,
			appIds: [APP],
			reviewDigest: review.review.reviewDigest,
		});
		if (!copy.ok) throw new Error(copy.message);
		const after = await getLookupTable(
			EDITOR_LOOKUP,
			lookupTableIdSchema.parse(copy.table.id),
		);
		expect(after.attributes?.map(({ wireName }) => wireName)).toEqual(
			attributes,
		);
		expect(
			after.columns
				.find(({ wireName }) => wireName === "aliases")
				?.properties?.map(({ wireName }) => wireName),
		).toEqual(properties);
		expect(after.attributes?.at(-1)?.id).not.toBe(
			before.attributes?.at(-1)?.id,
		);
	});

	it("rebinds a table-supplied case choice in an ordinary entry and its shared entry", async () => {
		await members();
		const source = await makeNovaTable(facilities);
		const blueprint = sharedVisitsBlueprint(APP);
		const [visit, referral] = ["Visit", "Follow a referral"].map((name) =>
			Object.values(blueprint.forms).find((form) => form.name === name),
		);
		if (!visit || !referral)
			throw new Error(
				"Expected the retained entries with separate case choices",
			);
		const doc = editDoc(blueprint, (doc) => {
			const original = doc.forms[visit.uuid].caseSelections?.[0];
			const shared = doc.forms[referral.uuid].shadowOf?.selections[0];
			if (!original || !shared)
				throw new Error(
					"Expected the retained entries with separate case choices",
				);
			original.source = {
				kind: "table",
				table: source.tableId,
				column: source.columns.code,
			};
			shared.source = {
				kind: "table",
				table: source.tableId,
				column: source.columns.name,
			};
		});
		await seedReader(doc, APP);
		const review = await reviewSeparateTable(EDITOR_LOOKUP, source.tableId);
		if (!review.ok) throw new Error(review.message);
		const copy = await separateLookupTable(EDITOR_LOOKUP, source.tableId, {
			...review.review.suggested,
			appIds: [APP],
			reviewDigest: review.review.reviewDigest,
		});
		if (!copy.ok) throw new Error(copy.message);
		const app = await loadApp(APP);
		if (!app) throw new Error("The chosen app is unavailable");
		const saved = hydratePersistedBlueprint(app.blueprint);
		const newId = lookupTableIdSchema.parse(copy.table.id);
		const newTable = await getLookupTable(EDITOR_LOOKUP, newId);
		for (const [form, field] of [
			[visit, "code"],
			[referral, "name"],
		] as const)
			expect(
				entrySelectionSettings(saved.forms[form.uuid])?.[0]?.source,
			).toEqual({
				kind: "table",
				table: newId,
				column: newTable.columns.find(({ wireName }) => wireName === field)?.id,
			});
	});

	it("copies an attribute-only lookup table and rebinds choice label and value", async () => {
		await members();
		const [created] = (
			await h.withTransaction(async (tx) =>
				applyLookupAuthoringBatchInTransaction(
					tx,
					await authorizeLookupWriteInTransaction(tx, EDITOR_LOOKUP, "edit"),
					{
						createTables: [
							{
								key: "attribute-only",
								name: "Tags",
								tag: "tags",
								columns: [],
								attributes: [{ wireName: "code", label: "Code" }],
								rows: [
									{
										key: "one",
										cells: [],
										content: { attributes: { code: "one" } },
									},
								],
							},
						],
					},
				),
			)
		).tables;
		const before = await getLookupTable(EDITOR_LOOKUP, created.tableId);
		const [member] = before.attributes ?? [];
		if (!member) throw new Error("Expected a row detail");
		const doc = buildDoc({
			appName: "Choose a tag",
			modules: [
				{
					name: "Tags",
					forms: [
						{
							name: "Choose tag",
							type: "survey",
							fields: [
								{
									id: "tag",
									kind: "single_select",
									optionsSource: {
										kind: "lookup",
										tableId: before.id,
										valueColumnId: { attributeId: member.id },
										labelColumnId: { attributeId: member.id },
									},
								},
							],
						},
					],
				},
			],
		});
		await seedReader(doc, APP);
		const review = await reviewSeparateTable(EDITOR_LOOKUP, before.id);
		if (!review.ok) throw new Error(review.message);
		const copy = await separateLookupTable(EDITOR_LOOKUP, before.id, {
			...review.review.suggested,
			appIds: [APP],
			reviewDigest: review.review.reviewDigest,
		});
		if (!copy.ok) throw new Error(copy.message);
		const after = await getLookupTable(
			EDITOR_LOOKUP,
			lookupTableIdSchema.parse(copy.table.id),
		);
		expect(after.columns).toEqual([]);
		const [newMember] = after.attributes ?? [];
		expect(newMember.id).not.toBe(member.id);
		expect(after.rows[0].attributes).toEqual({ [newMember.id]: "one" });
		const app = await loadApp(APP);
		if (!app) throw new Error("The chosen app is unavailable");
		expect(
			extractLookupReferenceTargets(
				hydratePersistedBlueprint(app.blueprint),
			).memberTargets?.map(({ memberId }) => memberId),
		).toEqual([newMember.id]);
	});

	it("refuses a copy whose current rows Nova doesn't hold by sending the person to refresh it, not as rows for certain workers", async () => {
		await members();
		const copy = await makeManagedCopy(h, EDITOR_LOOKUP, facilities, {
			server: "india",
			domain: "north",
		});
		await seedReader(readerOf([copy]), APP);
		/* Every worker receives the table, but the copy's inventory is not
		 * current, as a source read without its rows leaves it. */
		await sql`UPDATE lookup_tables SET hq_canonical = jsonb_set(hq_canonical, '{source,inventory}', '"unavailable"') WHERE id = ${copy.tableId}`.execute(
			h.db(),
		);
		expect(await reviewSeparateTable(EDITOR_LOOKUP, copy.tableId)).toEqual({
			ok: false,
			reason: "unsupported",
			message: SEPARATE_TABLE_ROWS_UNAVAILABLE,
		});
	});

	it("says the Project has no room for the copy, writing nothing, where its lookup storage would run out", async () => {
		const { copy } = await shared();
		const review = await reviewSeparateTable(EDITOR_LOOKUP, copy.tableId);
		if (!review.ok) throw new Error(review.message);
		const full =
			await sql`UPDATE lookup_storage_budgets SET capacity_bytes = used_bytes WHERE project_id = ${PROJECT}`.execute(
				h.db(),
			);
		expect(Number(full.numAffectedRows)).toBe(1);
		expect(
			await separateLookupTable(EDITOR_LOOKUP, copy.tableId, {
				name: "Clinic facilities",
				tag: "clinic_facilities",
				appIds: [APP],
				reviewDigest: review.review.reviewDigest,
			}),
		).toEqual({
			ok: false,
			reason: "unsupported",
			message: SEPARATE_TABLE_NO_ROOM,
		});
		const tables = await h
			.db()
			.selectFrom("lookup_tables")
			.select("tag")
			.execute();
		expect(tables.map((table) => table.tag)).toEqual(["facilities"]);
	});

	it("requires current source access before reviewing an assigned HQ table", async () => {
		await members();
		const copy = await makeManagedCopy(
			h,
			EDITOR_LOOKUP,
			{ ...facilities, isGlobal: false },
			{ server: "india", domain: "north" },
		);
		await seedReader(readerOf([copy]), APP);
		const review = await reviewSeparateTable(EDITOR_LOOKUP, copy.tableId);
		expect(review).toEqual({
			ok: false,
			reason: "not-permitted",
			message:
				"You can connect to the project space that manages this inventory to make a separate table.",
		});
	});
});
