import { type Kysely, sql } from "kysely";
import { v7 } from "uuid";
import { beforeEach, expect, it, vi } from "vitest";
import { withHttpPeer } from "@/__tests__/helpers/httpPeer";
import {
	up as addExactProgress,
	down as removeExactProgress,
} from "@/lib/case-store/migrations/20261211016000_lookup_exact_inventory_progress";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { repairLookupReferenceEdges } from "@/lib/db/apps";
import { withAppTx } from "@/lib/db/pg";
import { connect, readerOf } from "@/lib/deployment/__tests__/managedFixtures";
import {
	canonicalLookupTable,
	lookupDefinitionDigest,
} from "@/lib/deployment/hqResourceBaseline";
import { readLookupJsonDestination } from "@/lib/deployment/lookupJsonLedger";
import { planLookupJsonPublish } from "@/lib/deployment/lookupJsonPlan";
import {
	manageLookupTableInNova,
	refreshManagedLookupTable,
} from "@/lib/deployment/managedData";
import {
	reviewSeparateTable,
	separateLookupTable,
} from "@/lib/deployment/separateTable";
import { readWorkerLookupProjection } from "@/lib/deployment/workerLookupProjection";
import {
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { applyLookupAuthoringBatchInTransaction } from "../authoringBatch";
import { readLookupFixtureDataInTransaction } from "../fixtureSnapshot";
import { readInventoryPiece, readInventoryStatus } from "../generations/read";
import { reclaimLookupStorageBatch } from "../generations/recovery";
import { type InventoryAccess, lockInventoryScope } from "../generations/scope";
import {
	beginInventory,
	cancelInventory,
	checkInventoryRun,
	pauseInventory,
	promoteInventory,
	stageInventoryPage,
} from "../generations/store";
import {
	createManagedLookupTablesInTransaction,
	readManagedTableReview,
} from "../managed";
import {
	getLookupFixtureData,
	getLookupImportDefinition,
	getLookupTableWindow,
	updateLookupRow,
} from "../service";
import { authorizeLookupWriteInTransaction } from "../writerTransaction";

vi.mock("@/lib/commcare/encryption", () => ({
	decrypt: vi.fn(async () => "synthetic"),
}));
const h = setupAppStateTestDb("lookup_generations_", {
	authSchema: "migrated",
	poolMax: 3,
});
const scope = {
	actorId: "source-editor",
	projectId: "source-project",
	role: "editor",
};
const grant = { kind: "session", sessionId: "inventory-session" } as const;
const domain = "clinic";
const remoteId = "a".repeat(32);
const table = {
	id: remoteId,
	tag: "districts",
	fields: ["code"],
	fieldProperties: { code: [] },
	isGlobal: true,
	itemAttributes: [],
};
const canonical = canonicalLookupTable(table, null);
const candidate = {
	domain,
	server: "india",
	remoteId,
	canonicalDefinition: lookupDefinitionDigest(table),
	definitionDigest: "b".repeat(64),
	connectionEpoch: "11111111-1111-4111-8111-111111111111",
};

beforeEach(async () => {
	await h.seedProjectMember(scope.actorId, scope.projectId, "editor");
	await connect(h, scope.actorId, "india", [domain]);
	// The connection version the candidate was read under.
	await sql`UPDATE user_settings SET connection_epoch=${candidate.connectionEpoch} WHERE user_id=${scope.actorId}`.execute(
		h.db(),
	);
	await sql`INSERT INTO auth_session(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES
		(${grant.sessionId},'synthetic-session',${scope.actorId},now()+interval '1 hour',now(),now())`.execute(
		h.db(),
	);
});

async function managed(): Promise<InventoryAccess> {
	const tableId = lookupTableIdSchema.parse(v7());
	await withAppTx(async (tx) =>
		createManagedLookupTablesInTransaction(
			tx,
			await authorizeLookupWriteInTransaction(tx, scope, "edit"),
			[
				{
					binding: {
						tableId,
						tag: table.tag,
						columns: { code: lookupColumnIdSchema.parse(v7()) },
					},
					name: "Districts",
					content: { fields: ["code"], rows: [] },
					origin: {
						server: "india",
						domain,
						remoteId,
						canonical: { ...canonical },
					},
				},
			],
			new Date(),
		),
	);
	return { scope, grant, tableId };
}
async function used() {
	const result = await sql<{
		used_bytes: string;
	}>`SELECT used_bytes FROM lookup_storage_budgets WHERE project_id=${scope.projectId}`.execute(
		h.db(),
	);
	return Number(result.rows[0].used_bytes);
}
const row = {
	sourceId: "c".repeat(32),
	attributes: {},
	fields: { code: [{ value: "first", properties: {} }] },
};
const page = {
	start: 0,
	offset: 1,
	throughDigest: "d".repeat(64),
	rows: [row],
};
const witness = {
	throughDigest: page.throughDigest,
	definitionDigest: candidate.definitionDigest,
	offset: 1,
	totalCount: 1,
};

it("publishes only a bracketed stable inventory through Project refresh, retains exact lexical content across ranges, and stops ranges on grant expiry", async () => {
	const access = await managed();
	const raw = {
		id: remoteId,
		tag: table.tag,
		is_global: true,
		item_attributes: [],
		fields: [{ field_name: "code", properties: [] }],
	};
	const value = '🌱"'.repeat(19000);
	const scopePath = "/a/clinic/api";
	await withHttpPeer(async (peer) => {
		const host = peer.get("https://india.commcarehq.org");
		const reply = (path: string, body: object, times: number) =>
			host
				.intercept({
					path,
					method: "GET",
					headers: { authorization: "ApiKey account:synthetic" },
				})
				.reply(200, body)
				.times(times);
		reply(
			`${scopePath}/lookup_table/v1/?limit=1000`,
			{ meta: { offset: 0, total_count: 1, next: null }, objects: [raw] },
			1,
		);
		reply(`${scopePath}/lookup_table/v1/${remoteId}/`, raw, 2);
		reply(
			`${scopePath}/fixture/v1/?fixture_type_id=${remoteId}`,
			{
				meta: { offset: 0, total_count: 1, next: null },
				objects: [
					{
						id: row.sourceId,
						fixture_type: table.tag,
						fields: { code: value },
					},
				],
			},
			2,
		);
		expect(
			await refreshManagedLookupTable(scope, access.tableId, grant),
		).toMatchObject({
			ok: true,
			receipt: { changed: "definition" },
			table: {
				rowCount: null,
				dataBytes: null,
				hq: { source: { storage: "generation", inventory: "complete" } },
			},
		});
	});
	const status = await readInventoryStatus(access);
	expect(status.active?.totalRows).toBe(1);
	const heldBefore = await h.withTransaction((tx) =>
		lockInventoryScope(tx, access),
	);
	let piece = await readInventoryPiece(access);
	if (!piece.next || !piece.item)
		throw new Error("Expected a split source row.");
	const firstCursor = piece.next;
	let text = piece.item.part;
	while (piece.next) {
		piece = await readInventoryPiece(access, piece.next);
		if (!piece.item) throw new Error("Expected the rest of the row.");
		expect(piece.item.byteLength).toBeLessThanOrEqual(32768);
		text += piece.item.part;
	}
	expect(JSON.parse(text)).toEqual({
		sourceId: row.sourceId,
		attributes: {},
		fields: { code: [{ value, properties: {} }] },
	});
	const column = await h
		.db()
		.selectFrom("lookup_columns")
		.select("id")
		.where("table_id", "=", access.tableId)
		.executeTakeFirstOrThrow();
	const appId = "copy-the-current-inventory";
	await h.seedAppWithBlueprint(
		readerOf([
			{
				tableId: access.tableId,
				columns: { code: column.id, name: column.id },
			},
		]),
		{ id: appId, owner: "source-app-owner", projectId: scope.projectId },
	);
	await repairLookupReferenceEdges(appId);
	expect(await reviewSeparateTable(scope, access.tableId)).toMatchObject({
		ok: false,
		reason: "not-permitted",
	});
	await withHttpPeer(async (peer) => {
		const api = peer.get("https://india.commcarehq.org");
		api
			.intercept({ path: `${scopePath}/lookup_table/v1/${remoteId}/` })
			.reply(200, { ...raw, is_global: false });
		expect(
			await reviewSeparateTable(scope, access.tableId, grant),
		).toMatchObject({
			ok: false,
			reason: "review-moved",
			message: expect.stringContaining("changed who receives"),
		});
	});
	await withHttpPeer(async (peer) => {
		const api = peer.get("https://india.commcarehq.org");
		api
			.intercept({ path: `${scopePath}/lookup_table/v1/${remoteId}/` })
			.reply(200, raw)
			.times(2);
		api
			.intercept({
				path: `${scopePath}/fixture/v1/?fixture_type_id=${remoteId}&limit=1`,
			})
			.reply(200, {
				meta: { offset: 0, total_count: 1, next: null },
				objects: [
					{
						id: row.sourceId,
						fixture_type: table.tag,
						fields: { code: value },
					},
				],
			})
			.times(2);
		const review = await reviewSeparateTable(scope, access.tableId, grant);
		if (!review.ok) throw new Error(review.message);
		const copied = await separateLookupTable(
			scope,
			access.tableId,
			{
				...review.review.suggested,
				appIds: [appId],
				reviewDigest: review.review.reviewDigest,
			},
			grant,
		);
		if (!copied.ok) throw new Error(copied.message);
		const newId = lookupTableIdSchema.parse(copied.table.id);
		const [newRow] = await h
			.db()
			.selectFrom("lookup_rows")
			.select(["hq_row_id", "external_bytes"])
			.where("table_id", "=", newId)
			.execute();
		expect(newRow.hq_row_id).toBeNull();
		expect(Number(newRow.external_bytes)).toBe(Buffer.byteLength(value));
		expect(copied.table).toMatchObject({ rowCount: 1 });
		const heldAfter = await h.withTransaction((tx) =>
			lockInventoryScope(tx, access),
		);
		expect(heldAfter.table.active_generation_id).toBe(
			heldBefore.table.active_generation_id,
		);
		expect(heldAfter.scopeDigest).toBe(heldBefore.scopeDigest);
		expect((await readInventoryStatus(access)).active?.generationId).toBe(
			status.active?.generationId,
		);
	});
	await sql`UPDATE auth_session SET "expiresAt"=now() WHERE id=${grant.sessionId}`.execute(
		h.db(),
	);
	await expect(readInventoryPiece(access, firstCursor)).rejects.toMatchObject({
		code: "not_found",
	});
});

it("reads previously hidden detail before transferring a paged global table, without reusing an ordinary refresh prefix", async () => {
	const access = await managed();
	await sql`UPDATE auth_member SET role='admin'
		WHERE "userId"=${scope.actorId} AND "organizationId"=${scope.projectId}`.execute(
		h.db(),
	);
	const admin = { ...scope, role: "admin" };
	const api = "/a/clinic/api";
	const raw = {
		id: remoteId,
		tag: table.tag,
		is_global: true,
		item_attributes: [],
		fields: [{ field_name: "code", properties: [] }],
	};
	const tableList = {
		meta: { offset: 0, total_count: 1, next: null },
		objects: [raw],
	};
	const secondId = "d".repeat(32);
	const listedRows = [
		{ id: row.sourceId, fixture_type: table.tag, fields: { code: "first" } },
		{ id: secondId, fixture_type: table.tag, fields: { code: "first" } },
	];
	const listing = {
		meta: { offset: 0, total_count: 2, next: null },
		objects: listedRows,
	};
	const exact = {
		id: row.sourceId,
		data_type_id: remoteId,
		sort_key: 9,
		item_attributes: { old_status: "retained for future HQ edits" },
		fields: {
			code: { field_list: [{ field_value: "first", properties: {} }] },
		},
	};
	await withHttpPeer(async (peer) => {
		const host = peer.get("https://india.commcarehq.org");
		const serve = (path: string, body: object) =>
			host.intercept({ path, method: "GET" }).reply(200, body).persist();
		serve(`${api}/lookup_table/v1/?limit=1000`, tableList);
		serve(`${api}/lookup_table/v1/${remoteId}/`, raw);
		serve(`${api}/fixture/v1/?fixture_type_id=${remoteId}`, listing);
		const refreshed = await refreshManagedLookupTable(
			admin,
			access.tableId,
			grant,
		);
		expect(refreshed).toMatchObject({ ok: true });
		const shallow = await readManagedTableReview(
			scope.projectId,
			access.tableId,
		);
		if (!shallow) throw Error("Missing management review");
		expect(shallow.definition.hq?.source?.requireRowDetails).toBeUndefined();
		const visible = await readInventoryStatus(access);
		expect(visible.active?.totalRows).toBe(2);

		const { run: ordinary } = await beginInventory(access, candidate);
		await stageInventoryPage(ordinary, page);
		await pauseInventory(ordinary);
		expect((await readInventoryStatus(access)).staged?.generationId).toBe(
			ordinary.id,
		);

		const nativeFixture =
			'<fixture user_id="u1" id="item-list:districts"><districts_list><districts><code>first</code></districts><districts><code>first</code></districts></districts_list></fixture>';
		const restore = (token: string, changed: boolean) =>
			`<OpenRosaResponse xmlns="http://openrosa.org/http/response"><message nature="ota_restore_success">OK</message><Sync xmlns="http://commcarehq.org/sync"><restore_id>${token}</restore_id></Sync><Registration xmlns="http://openrosa.org/user/registration"><username>account</username><uuid>u1</uuid><user_data><data key="commcare_user_type">web</data><data key="commcare_project">clinic</data></user_data></Registration><fixture user_id="u1" id="user-groups"><groups/></fixture>${changed ? nativeFixture : ""}</OpenRosaResponse>`;
		const fullRestore = "/a/clinic/phone/restore/?overwrite_cache=true";
		let start = 0;
		let rejectFullRestore = 0;
		host
			.intercept({ path: fullRestore })
			.reply(() => {
				start++;
				return start === rejectFullRestore
					? { statusCode: 429, data: "" }
					: { statusCode: 200, data: restore(`full-${start}`, true) };
			})
			.persist();
		let delta = 0;
		let nativeSourceChanged = false;
		host
			.intercept({
				path: (path) => path.startsWith(fullRestore + "&since=full-"),
			})
			.reply(() => ({
				statusCode: 200,
				data: restore(`delta-${++delta}`, nativeSourceChanged),
			}))
			.persist();
		const detail = `${api}/lookup_table_item/v1/`;
		const second = { ...exact, id: secondId, sort_key: 10 };
		const verify = () =>
			manageLookupTableInNova(
				admin,
				access.tableId,
				shallow.reviewDigest,
				grant,
			);
		serve(`${api}/fixture/v1/?fixture_type_id=${remoteId}&offset=1`, {
			meta: { offset: 1, total_count: 2, next: null },
			objects: listedRows.slice(1),
		});
		// The pause occurs after the first row succeeded. The next request
		// must resume at native offset 1 before starting its independent pass.
		host.intercept({ path: detail + row.sourceId + "/" }).reply(200, exact);
		host.intercept({ path: detail + secondId + "/" }).reply(429, {});
		expect(await verify()).toMatchObject({ ok: false, reason: "unavailable" });
		const firstPause = await readInventoryStatus(access);
		expect(firstPause.active).toEqual(visible.active);
		expect(firstPause.staged).toMatchObject({ rowsRead: 1, transfer: true });
		host.intercept({ path: detail + secondId + "/" }).reply(200, second);
		host.intercept({ path: detail + row.sourceId + "/" }).reply(200, exact);
		host.intercept({ path: detail + secondId + "/" }).reply(429, {});
		expect(await verify()).toMatchObject({ ok: false, reason: "unavailable" });
		expect((await readInventoryStatus(access)).staged).toMatchObject({
			generationId: firstPause.staged?.generationId,
			rowsRead: 2,
			transfer: true,
		});
		host.intercept({ path: detail + secondId + "/" }).reply(200, second);
		expect(
			await manageLookupTableInNova(
				admin,
				access.tableId,
				shallow.reviewDigest,
				grant,
			),
		).toMatchObject({
			ok: false,
			reason: "review-moved",
			message: expect.stringContaining("verified the full source rows"),
		});
		// Parts of the obsolete refresh are retired atomically on promotion.
		const retired = await sql<{
			state: string;
		}>`SELECT state FROM lookup_generations
			WHERE id=${ordinary.id}`.execute(h.db());
		expect(retired.rows[0]?.state).toBe("retired");
		const detailed = await readManagedTableReview(
			scope.projectId,
			access.tableId,
		);
		if (!detailed) throw Error("Missing verified management review");
		expect(detailed.reviewDigest).not.toBe(shallow.reviewDigest);
		expect(detailed.definition.hq).toMatchObject({
			managedBy: "commcare-hq",
			source: { requireRowDetails: true },
		});
		expect((await readInventoryStatus(access)).active?.generationId).not.toBe(
			visible.active?.generationId,
		);
		const piece = await readInventoryPiece(access);
		expect(JSON.parse(piece.item?.part ?? "")).toMatchObject({
			sourceId: row.sourceId,
			sortKey: 9,
			attributes: { old_status: "retained for future HQ edits" },
		});

		let latestDetail = exact;
		host
			.intercept({ path: `${detail}${row.sourceId}/` })
			.reply(() => ({
				statusCode: 200,
				data: latestDetail,
			}))
			.persist();
		serve(detail + secondId + "/", second);
		const transfer = () =>
			manageLookupTableInNova(
				admin,
				access.tableId,
				detailed.reviewDigest,
				grant,
			);
		rejectFullRestore = start + 2;
		expect(await transfer()).toMatchObject({ ok: false });
		const paused = await readInventoryStatus(access);
		expect(paused.staged).toMatchObject({ rowsRead: 2, transfer: true });
		const verified = await sql<{
			count: string;
		}>`SELECT verified_ordinal AS count
			FROM lookup_generations WHERE id=${paused.staged?.generationId}`.execute(
			h.db(),
		);
		expect(Number(verified.rows[0]?.count)).toBe(2);
		// This change is visible only in the native detailed row and change
		// receipt. The two workers' fixture rows still look the same.
		latestDetail = {
			...exact,
			item_attributes: { old_status: "Edited while Nova was paused" },
		};
		nativeSourceChanged = true;
		expect(await transfer()).toMatchObject({
			ok: false,
			reason: "state-changed",
		});
		expect((await readInventoryStatus(access)).active).toEqual(paused.active);
		expect((await readInventoryStatus(access)).staged).toBeNull();
		latestDetail = exact;
		nativeSourceChanged = false;
		expect(await transfer()).toMatchObject({
			ok: true,
			table: { hq: { managedBy: "nova" } },
		});
		const [held] = await h
			.db()
			.selectFrom("lookup_rows")
			.select(["hq_row_id", "hq_sort_key", "content"])
			.where("table_id", "=", access.tableId)
			.orderBy("hq_sort_key")
			.execute();
		expect(held).toMatchObject({
			hq_row_id: row.sourceId,
			hq_sort_key: 9,
			content: {
				dormant: { attributes: { old_status: "retained for future HQ edits" } },
			},
		});
		const { ledger } = await readLookupJsonDestination(h.db(), {
			projectId: scope.projectId,
			server: "india",
			domain,
			tableId: access.tableId,
		});
		if (!ledger)
			throw Error(
				"The verified global source did not retain a publishing ledger",
			);
		expect(ledger.rows.map((row) => [row.remoteId, row.sortKey])).toEqual([
			[row.sourceId, 9],
			[secondId, 10],
		]);
		const planned = planLookupJsonPublish({
			definition: {
				tag: table.tag,
				fields: [{ name: "code", properties: [] }],
				itemAttributes: [],
			},
			rows: ledger.rows.map(({ novaRowId }, index) => ({
				novaRowId,
				content: {
					fields: {
						code: [{ value: index === 0 ? "first" : " 007 ", properties: {} }],
					},
					itemAttributes: { old_status: "retained for future HQ edits" },
				},
			})),
			ledger,
			remote: {
				id: remoteId,
				tag: table.tag,
				isGlobal: true,
				definitionDigest: ledger.definitionDigest,
				rows: ledger.rows.map(({ remoteId, ...row }) => ({
					...row,
					id: remoteId,
				})),
			},
		});
		expect(planned).toMatchObject({
			kind: "operations",
			operations: [
				{
					kind: "update-row",
					novaRowId: ledger.rows[1].novaRowId,
					remoteId: secondId,
					row: {
						sortKey: 10,
						fields: { code: [{ value: " 007 ", properties: {} }] },
					},
				},
			],
		});
	});
});

it("charges existing inventory when the database adds progress and refunds exactly those bytes on cleanup", async () => {
	const access = await managed();
	const before = await used();
	const { run } = await beginInventory(access, candidate);
	await stageInventoryPage(run, page);
	// Pre-upgrade rows had no second-pass content hash.
	await sql`UPDATE lookup_generation_rows SET content_digest=NULL WHERE generation_id=${run.id}`.execute(
		h.db(),
	);
	const staged = await used();
	expect(staged).toBeGreaterThan(before);

	await h.withTransaction(async (tx) => {
		const db = tx as unknown as Kysely<unknown>;
		await removeExactProgress(db);
		const preMigration = await sql<{ used_bytes: string }>`
			SELECT used_bytes FROM lookup_storage_budgets WHERE project_id=${scope.projectId}
		`.execute(tx);
		expect(Number(preMigration.rows[0].used_bytes)).toBeLessThan(staged);
		await addExactProgress(db);
	});
	expect(await used()).toBe(staged);
	await cancelInventory(access, run.id);
	for (;;) {
		if (
			!(await h.withTransaction((tx) =>
				reclaimLookupStorageBatch(tx, scope.projectId),
			))
		)
			break;
	}
	expect(await used()).toBe(before);
});

it("deduplicates only byte-identical contiguous pages, fences abandoned writers, and never spends a retired generation before deletion", async () => {
	const access = await managed();
	const before = await used();
	const { run } = await beginInventory(access, candidate);
	await stageInventoryPage(run, page);
	const staged = await used();
	await stageInventoryPage(run, page);
	expect(await used()).toBe(staged);
	await expect(
		stageInventoryPage(run, { ...page, rows: [{ ...row, fields: {} }] }),
	).rejects.toMatchObject({ code: "conflict" });
	await expect(
		stageInventoryPage(run, { ...page, start: 2, offset: 3 }),
	).rejects.toMatchObject({ code: "conflict" });
	await expect(
		stageInventoryPage(run, { ...page, start: 1, offset: 2 }),
	).rejects.toMatchObject({ code: "conflict" });
	expect((await readInventoryStatus(access)).active).toBeNull();
	await pauseInventory(run);
	const resumed = await beginInventory(access, candidate);
	expect(resumed.run.id).toBe(run.id);
	expect(resumed.checkpoint).toEqual({
		offset: 1,
		throughDigest: page.throughDigest,
	});
	await expect(checkInventoryRun(run)).rejects.toMatchObject({
		code: "conflict",
	});
	await expect(
		promoteInventory(
			resumed.run,
			{ ...witness, totalCount: 2 },
			{ ...canonical },
		),
	).rejects.toMatchObject({ code: "conflict" });
	await cancelInventory(access);
	await expect(
		promoteInventory(resumed.run, witness, { ...canonical }),
	).rejects.toMatchObject({ code: "conflict" });
	expect(await used()).toBeGreaterThan(before);
	while (
		await withAppTx((tx) => reclaimLookupStorageBatch(tx, scope.projectId))
	) {
		/* Each iteration commits a bounded refund. */
	}
	expect(await used()).toBe(before);
	expect(
		await withAppTx((tx) => reclaimLookupStorageBatch(tx, scope.projectId)),
	).toBe(false);
});

it("fences the original runner after lease recovery, rechecks membership, and holds the old inventory on an over-budget refresh", async () => {
	const access = await managed();
	const { run } = await beginInventory(access, candidate);
	await stageInventoryPage(run, page);
	await sql`UPDATE lookup_generations SET lease_until=now() WHERE id=${run.id}`.execute(
		h.db(),
	);
	const resumed = await beginInventory(access, candidate);
	expect(resumed.run.id).toBe(run.id);
	await pauseInventory(run);
	await checkInventoryRun(resumed.run);
	await promoteInventory(resumed.run, witness, {
		...canonical,
		source: {
			...canonical.source,
			inventory: "complete",
			storage: "generation",
		},
	});
	const first = await readInventoryPiece(access);
	const refresh = await beginInventory(access, candidate);
	await sql`UPDATE lookup_storage_budgets SET capacity_bytes=used_bytes+3000 WHERE project_id=${scope.projectId}`.execute(
		h.db(),
	);
	await expect(
		stageInventoryPage(refresh.run, {
			...page,
			rows: [
				{
					...row,
					fields: { code: [{ value: "x".repeat(10_000), properties: {} }] },
				},
			],
		}),
	).rejects.toMatchObject({ code: "storage_limit" });
	expect(await readInventoryPiece(access)).toEqual(first);
	await sql`UPDATE auth_member SET role='viewer' WHERE "organizationId"=${scope.projectId} AND "userId"=${scope.actorId}`.execute(
		h.db(),
	);
	await expect(readInventoryPiece(access)).rejects.toMatchObject({
		code: "not_found",
	});
	await expect(stageInventoryPage(refresh.run, page)).rejects.toMatchObject({
		code: "not_found",
	});
	await sql`UPDATE auth_member SET role='editor' WHERE "organizationId"=${scope.projectId} AND "userId"=${scope.actorId}`.execute(
		h.db(),
	);
	await expect(checkInventoryRun(refresh.run)).rejects.toMatchObject({
		code: "conflict",
	});
});

it("reconciles a changed definition at promotion, holds its stable identities and transfers exact large leaves only after a full current global restore", async () => {
	const appId = await h.seedApp({
		owner: scope.actorId,
		project_id: scope.projectId,
	});
	await sql`INSERT INTO app_deployments(app_id,project_id,server,domain,state,created_by) VALUES (${appId},${scope.projectId},'india',${domain},'preflight',${scope.actorId})`.execute(
		h.db(),
	);
	await sql`UPDATE auth_member SET role='admin' WHERE "userId"=${scope.actorId} AND "organizationId"=${scope.projectId}`.execute(
		h.db(),
	);
	const access = await managed();
	const admin = { ...scope, role: "admin" };
	const codeId = (await readManagedTableReview(scope.projectId, access.tableId))
		?.definition.columns[0].id;
	const raw = {
		id: remoteId,
		tag: table.tag,
		is_global: true,
		item_attributes: [],
		fields: [
			{ field_name: "code", properties: [] },
			{ field_name: "name", properties: ["lang"] },
		],
	};
	const value = "🌱".repeat(17000) + "007 ";
	const sourceDetails = Object.fromEntries(
		Array.from({ length: 6 }, (_, index) => [
			`old_${index}`,
			` ${String(index).repeat(49_998)} `,
		]),
	);
	const xmlDetails = Object.entries(sourceDetails)
		.map(([key, text]) => ` ${key}="${text}"`)
		.join("");
	const dormantText = "d".repeat(66_000);
	const dormantDetail = "x".repeat(66_001);
	const dormantAttribute = "a".repeat(66_002);
	const api = "/a/clinic/api";
	const source = await withHttpPeer(async (peer) => {
		const host = peer.get("https://india.commcarehq.org");
		const serve = (path: string, body: object | string) =>
			host
				.intercept({
					path,
					method: "GET",
					headers: { authorization: "ApiKey account:synthetic" },
				})
				.reply(200, body)
				.persist();
		serve(api + "/lookup_table/v1/?limit=1000", {
			meta: { offset: 0, total_count: 1, next: null },
			objects: [raw],
		});
		serve(api + "/lookup_table/v1/" + remoteId + "/", raw);
		serve(api + "/fixture/v1/?fixture_type_id=" + remoteId, {
			meta: { offset: 0, total_count: 1, next: null },
			objects: [
				{
					id: row.sourceId,
					fixture_type: table.tag,
					fields: { code: "007", name: value, retired: dormantText },
				},
			],
		});
		serve(api + "/lookup_table_item/v1/" + row.sourceId + "/", {
			id: row.sourceId,
			data_type_id: remoteId,
			sort_key: 71,
			item_attributes: { old_location: dormantAttribute },
			fields: {
				code: { field_list: [{ field_value: "007", properties: {} }] },
				retired: {
					field_list: [
						{
							field_value: dormantText,
							properties: { original: dormantDetail },
						},
					],
				},
				name: {
					field_list: [
						{
							field_value: value,
							properties: { lang: "sw", ...sourceDetails },
						},
					],
				},
			},
		});
		const refreshed = await refreshManagedLookupTable(
			admin,
			access.tableId,
			grant,
		);
		expect(refreshed).toMatchObject({
			ok: true,
			receipt: { changed: "definition", addedColumns: [{ wireName: "name" }] },
		});
		const review = await readManagedTableReview(
			scope.projectId,
			access.tableId,
		);
		if (!review) throw Error("Missing management review");
		expect(review.definition.columns[0].id).toBe(codeId);
		const column = review.definition.columns[1];
		expect(column).toMatchObject({
			wireName: "name",
			index: "unobserved",
			repeated: true,
			properties: [{ wireName: "lang" }],
		});
		const status = await readInventoryStatus(access);
		expect(status.active?.totalRows).toBe(1);
		const fixture = (
			text: string,
		) => `<OpenRosaResponse xmlns="http://openrosa.org/http/response"><message nature="ota_restore_success">OK</message>
            <Sync xmlns="http://commcarehq.org/sync"><restore_id>token</restore_id></Sync>
            <Registration xmlns="http://openrosa.org/user/registration"><username>account</username><uuid>u1</uuid><user_data><data key="commcare_user_type">web</data><data key="commcare_project">clinic</data></user_data></Registration>
            <fixture user_id="u1" id="user-groups"><groups/></fixture>
            <schema id="item-list:districts"><indices><index>name</index></indices></schema><fixture indexed="true" user_id="u1" id="item-list:districts"><districts_list>
            <districts><code>007</code><name lang="sw"${xmlDetails}>${text}</name></districts></districts_list></fixture></OpenRosaResponse>`;
		const restore = "/a/clinic/phone/restore/?overwrite_cache=true";
		const worker = () =>
			readWorkerLookupProjection(
				{
					scope: {
						appId,
						projectId: scope.projectId,
						actorUserId: scope.actorId,
					},
					grant,
				},
				[access.tableId],
			);
		host.intercept({ path: restore, method: "GET" }).reply(200, fixture(value));
		const indexed = await worker();
		expect(indexed.definitions[0].columns.map((c) => [c.id, c.index])).toEqual([
			[codeId, undefined],
			[column.id, "indexed"],
		]);
		host.intercept({ path: restore, method: "GET" }).reply(
			200,
			fixture(value)
				.replace(/<schema[^>]*>.*?<\/schema>/, "")
				.replace('indexed="true" ', ""),
		);
		const plain = await worker();
		expect(plain.definitions[0].columns.map((c) => c.index)).toEqual([
			undefined,
			undefined,
		]);
		expect(plain.workerBinding).not.toBe(indexed.workerBinding);
		expect(
			(await readManagedTableReview(scope.projectId, access.tableId))
				?.definition.columns[1].index,
		).toBe("unobserved");
		host.intercept({ path: restore, method: "GET" }).reply(200, fixture(value));
		host
			.intercept({ path: restore, method: "GET" })
			.reply(200, fixture(`${value}stale`));
		host
			.intercept({
				path: `${restore}&since=token`,
			})
			.reply(
				200,
				fixture(value)
					.replace(
						"<restore_id>token</restore_id>",
						"<restore_id>continued</restore_id>",
					)
					.replace(/<schema[^>]*>[\s\S]*?<\/fixture>/, ""),
			);
		const stale = await manageLookupTableInNova(
			admin,
			access.tableId,
			review.reviewDigest,
			grant,
		);
		expect(stale).toMatchObject({ ok: false, reason: "unsupported" });
		expect((await readInventoryStatus(access)).active?.generationId).toBe(
			status.active?.generationId,
		);
		expect(
			await h
				.db()
				.selectFrom("lookup_rows")
				.select("id")
				.where("table_id", "=", access.tableId)
				.execute(),
		).toEqual([]);
		host
			.intercept({ path: restore, method: "GET" })
			.reply(200, fixture(value))
			.times(3);
		expect(
			await manageLookupTableInNova(
				admin,
				access.tableId,
				review.reviewDigest,
				grant,
			),
		).toMatchObject({ ok: true, table: { hq: { managedBy: "nova" } } });
		return column;
	});
	const adopted = await getLookupImportDefinition(admin, access.tableId);
	expect(adopted.columns.map(({ id, index }) => ({ id, index }))).toEqual([
		{ id: codeId, index: undefined },
		{ id: source.id, index: "indexed" },
	]);
	const rowStored = await h
		.db()
		.selectFrom("lookup_rows")
		.select([
			"id",
			"hq_row_id",
			"hq_sort_key",
			"values",
			"content",
			"external_bytes",
		])
		.where("table_id", "=", access.tableId)
		.executeTakeFirstOrThrow();
	expect(rowStored).toMatchObject({
		hq_row_id: row.sourceId,
		hq_sort_key: 71,
		values: { [String(codeId)]: "007" },
		content: {
			dormant: {
				attributes: { old_location: "" },
				fields: { retired: [{ value: "", properties: { original: "" } }] },
			},
			occurrences: {
				[source.id]: [
					{
						text: "",
						properties: { [String(source.properties?.[0].id)]: "sw" },
						restoredAttributes: { ...sourceDetails, old_5: "" },
					},
				],
			},
		},
	});
	expect(Number(rowStored.external_bytes)).toBe(
		Buffer.byteLength(value) +
			Buffer.byteLength(sourceDetails.old_5) +
			Buffer.byteLength(dormantText) +
			Buffer.byteLength(dormantDetail) +
			Buffer.byteLength(dormantAttribute),
	);
	const hydrated = await getLookupFixtureData(admin, [access.tableId]);
	expect(
		hydrated.rowsByTable.get(access.tableId)?.[0].occurrences?.[source.id]?.[0],
	).toEqual({
		text: value,
		properties: { [String(source.properties?.[0].id)]: "sw" },
		restoredAttributes: sourceDetails,
	});
	expect(hydrated.rowsByTable.get(access.tableId)?.[0].dormant).toBeUndefined();
	const inventory = await withAppTx((tx) =>
		readLookupFixtureDataInTransaction(
			tx,
			scope.projectId,
			[access.tableId],
			"project-editor",
		),
	);
	expect(inventory.rowsByTable.get(access.tableId)?.[0].dormant).toEqual({
		attributes: { old_location: dormantAttribute },
		fields: {
			retired: [
				{ value: dormantText, properties: { original: dormantDetail } },
			],
		},
	});

	const stored = await sql<{
		text: string;
		digest: string;
		slot: string[];
	}>`SELECT string_agg(convert_from(b.body,'UTF8'),'' ORDER BY s.byte_offset) AS text,r.digest,r.slot
        FROM lookup_cell_value_refs r JOIN lookup_cell_segments s USING(project_id,value_id) JOIN lookup_cell_blobs b ON b.project_id=s.project_id AND b.id=s.blob_id
        WHERE r.project_id=${scope.projectId} AND r.table_id=${access.tableId} GROUP BY r.digest,r.slot`.execute(
		h.db(),
	);
	expect(stored.rows).toEqual(
		expect.arrayContaining([
			{
				text: value,
				digest: expect.any(String),
				slot: ["occurrence", source.id, "0"],
			},
			{
				text: sourceDetails.old_5,
				digest: expect.any(String),
				slot: ["source-property", source.id, "0", "old_5"],
			},
		]),
	);
	expect(stored.rows).toHaveLength(5);

	/* A whole-row replacement drops the row's large text, so it is refused
	 * while a value keeps a large detail CommCare HQ restored on it. */
	const listed = await getLookupTableWindow(admin, access.tableId);
	const [heldRow] = listed.rows;
	await expect(
		updateLookupRow(admin, {
			tableId: access.tableId,
			expectedTableRevision: listed.tableRevision,
			rowId: heldRow.id,
			values: heldRow.values,
			content: { occurrences: heldRow.occurrences },
		}),
	).rejects.toMatchObject({
		code: "invalid_input",
		message: expect.stringContaining("keep large details from CommCare HQ"),
	});
	expect(
		(
			await sql`SELECT 1 FROM lookup_cell_value_refs WHERE project_id=${scope.projectId} AND table_id=${access.tableId} AND slot[1]='source-property'`.execute(
				h.db(),
			)
		).rows,
	).toHaveLength(1);

	const tableBefore = await getLookupTableWindow(admin, access.tableId);
	await h.withTransaction(async (tx) =>
		applyLookupAuthoringBatchInTransaction(
			tx,
			await authorizeLookupWriteInTransaction(tx, admin, "edit"),
			{
				updateTables: [
					{
						tableId: access.tableId,
						expectedTableRevision: tableBefore.tableRevision,
						columnOperations: [
							{
								kind: "update",
								columnId: source.id,
								properties: [
									...(source.properties ?? []).map(
										({ id, wireName, label }) => ({ id, wireName, label }),
									),
									{ wireName: "old_5", label: "Reintroduced detail" },
								],
							},
						],
					},
				],
			},
		),
	);
	const afterClaim = await getLookupFixtureData(admin, [access.tableId]);
	const detail = afterClaim.definitions[0].columns[1].properties?.find(
		({ wireName }) => wireName === "old_5",
	);
	if (!detail) throw new Error("The restored detail lost its declaration.");
	const item = afterClaim.rowsByTable.get(access.tableId)?.[0].occurrences?.[
		source.id
	]?.[0];
	expect(item?.properties[detail.id]).toBe(sourceDetails.old_5);
	expect(item?.restoredAttributes).not.toHaveProperty("old_5");
	const remapped = await sql<{
		slot: string[];
	}>`SELECT slot FROM lookup_cell_value_refs
		WHERE project_id=${scope.projectId} AND table_id=${access.tableId}`.execute(
		h.db(),
	);
	expect(remapped.rows.map(({ slot }) => slot)).toContainEqual([
		"property",
		source.id,
		"0",
		detail.id,
	]);
});
