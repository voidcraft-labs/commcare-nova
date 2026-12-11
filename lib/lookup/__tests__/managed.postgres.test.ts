// Live-Postgres coverage for lookup tables CommCare HQ manages: the refusal
// every writer meets, the create arm and the refresh arm.

import { createHash } from "node:crypto";
import { sql, type Transaction } from "kysely";
import { Client, type Notification } from "pg";
import { v7 } from "uuid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildLookupFixtures } from "@/lib/commcare/lookup/fixtures";
import {
	lookupJsonDefinition,
	lookupJsonRowContent,
} from "@/lib/commcare/lookup/jsonRows";
import { lookupWireNaming } from "@/lib/commcare/lookup/naming";
import { workerFixtureRow } from "@/lib/commcare/lookup/row";
import { lookupWorkbookTypesRows } from "@/lib/commcare/lookup/workbookRows";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import {
	readLookupReferencingApps,
	replaceLookupReferenceEdges,
} from "@/lib/db/lookupReferenceEdges";
import { type AppDatabase, LOOKUP_STREAM_CHANNEL } from "@/lib/db/pg";
import { managedLookupContentOf } from "@/lib/deployment/reading/projectData/lookupTables";
import { workerFixtureRowBinder } from "@/lib/deployment/workerLookupRows";
import {
	type LookupColumnId,
	type LookupTableId,
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { HAND_BACK_OVERTAKEN } from "@/lib/publish/managedData";
import { applyLookupAuthoringBatchInTransaction } from "../authoringBatch";
import { LookupError } from "../errors";
import {
	createManagedLookupTablesInTransaction,
	LookupReviewMovedError,
	type ManagedLookupContent,
	type ManagedOriginWrite,
	type ManagedTableReviewed,
	refreshManagedLookupTableInTransaction,
	takeOverManagedLookupTableInTransaction,
} from "../managed";
import {
	applyLookupSchemaGovernance,
	LookupSchemaGovernanceError,
} from "../schemaGovernance";
import {
	addLookupColumn,
	createLookupRow,
	createLookupTable,
	deleteLookupRow,
	getLookupFixtureData,
	getLookupManifest,
	getLookupTable,
	getLookupTableWindow,
	moveLookupColumn,
	moveLookupRow,
	replaceLookupRows,
	updateLookupColumnLabel,
	updateLookupColumnWireName,
	updateLookupRow,
	updateLookupTableName,
	updateLookupTableTag,
} from "../service";
import type {
	LookupAuthoringExistingTable,
	LookupRowValues,
	LookupScope,
	LookupTableSnapshot,
} from "../types";
import {
	authorizeLookupWriteInTransaction,
	LookupAuthorityError,
} from "../writerTransaction";

/* Three connections: a held hand-back, an author's write waiting at its lock,
 * and the observer that sees it wait. */
const h = setupAppStateTestDb("lookup_managed_", { poolMax: 3 });

const SCOPE: LookupScope = {
	projectId: "project-managed",
	actorId: "managed-writer",
	role: "owner",
};
const DOMAIN = "district-health";

/* Every lookup writer reads its member's role on its own transaction. */
beforeEach(async () => {
	await h.seedProjectMember(SCOPE.actorId, SCOPE.projectId, "owner");
});

/** The authority a production caller reads on the write's own transaction. */
function authorized(
	tx: Transaction<AppDatabase>,
	capability: "edit" | "delete" = "delete",
	writer: { readonly projectId: string; readonly actorId: string } = SCOPE,
) {
	return authorizeLookupWriteInTransaction(tx, writer, capability);
}

/**
 * The table as a person or a reading reviews it before an adoption: its
 * revisions and the apps whose edges name it, read now.
 */
async function reviewedNow(
	tableId: LookupTableId,
): Promise<ManagedTableReviewed> {
	const table = await getLookupTable(SCOPE, tableId);
	const readers = await readLookupReferencingApps(h.db(), {
		projectId: SCOPE.projectId,
		tableId,
	});
	return {
		definitionRevision: table.definitionRevision,
		rowsRevision: table.rowsRevision,
		readerAppIds: readers.map((app) => app.appId).sort(),
	};
}
const AT = new Date("2026-11-01T09:30:00.000Z");
const LATER = new Date("2026-11-02T10:00:00.000Z");

const FIELDS = ["name", "code", "count"] as const;
const CONTENT: ManagedLookupContent = {
	fields: FIELDS,
	rows: [
		{ name: "Alpha", code: "001" },
		{ name: "Beta", code: "002" },
	],
};

function canonicalOf(
	fields: readonly string[],
	rows: ManagedLookupContent["rows"],
	remoteId = "hq-table-1",
): Readonly<Record<string, unknown>> {
	const content = {
		fields: fields.map((name) => ({ name, properties: [] })),
		rowCount: rows.length,
		rows,
	};
	return {
		remoteId,
		...content,
		digest: createHash("sha256").update(JSON.stringify(content)).digest("hex"),
	};
}

function originFor(
	content: ManagedLookupContent,
	remoteId = "hq-table-1",
): ManagedOriginWrite {
	return {
		server: "production",
		domain: DOMAIN,
		remoteId,
		canonical: canonicalOf(content.fields, content.rows, remoteId),
	};
}

function bindingFor(tag: string, fields: readonly string[]) {
	return {
		tag,
		tableId: lookupTableIdSchema.parse(v7()),
		columns: Object.fromEntries(
			fields.map((field) => [field, lookupColumnIdSchema.parse(v7())]),
		),
	};
}

async function createManaged(
	tag = "districts",
	content: ManagedLookupContent = CONTENT,
): Promise<LookupTableSnapshot> {
	const binding = bindingFor(tag, content.fields);
	await h
		.db()
		.transaction()
		.execute(async (tx) =>
			createManagedLookupTablesInTransaction(
				tx,
				await authorized(tx),
				[{ binding, name: tag, content, origin: originFor(content) }],
				AT,
			),
		);
	return getLookupTable(SCOPE, binding.tableId);
}

async function takeOver(tableId: LookupTableId): Promise<void> {
	await h
		.db()
		.updateTable("lookup_tables")
		.set({ hq_taken_over_at: LATER, hq_taken_over_by: SCOPE.actorId })
		.where("project_id", "=", SCOPE.projectId)
		.where("id", "=", tableId)
		.execute();
}

function columnId(
	table: LookupTableSnapshot,
	wireName: string,
): LookupColumnId {
	const column = table.columns.find((item) => item.wireName === wireName);
	if (column === undefined) throw new Error(`No column ${wireName}`);
	return column.id;
}

function values(
	entries: readonly (readonly [LookupColumnId, string | number])[],
): LookupRowValues {
	const result: LookupRowValues = {};
	for (const [id, value] of entries) result[id] = value;
	return result;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("Expected the call to be refused.");
}

function inBatch(
	update: Omit<
		LookupAuthoringExistingTable,
		"tableId" | "expectedTableRevision"
	>,
) {
	return (table: LookupTableSnapshot) =>
		h
			.db()
			.transaction()
			.execute(async (tx) =>
				applyLookupAuthoringBatchInTransaction(tx, await authorized(tx), {
					updateTables: [
						{
							tableId: table.id,
							expectedTableRevision: table.tableRevision,
							...update,
						},
					],
				}),
			);
}

/** One entry per writer path an author reaches a table by. */
function authorWrites(): readonly {
	readonly label: string;
	readonly governance?: true;
	readonly run: (table: LookupTableSnapshot) => Promise<unknown>;
}[] {
	const revision = (table: LookupTableSnapshot) => ({
		tableId: table.id,
		expectedTableRevision: table.tableRevision,
	});
	return [
		{
			label: "updateLookupTableName",
			run: (t) =>
				updateLookupTableName(SCOPE, { ...revision(t), name: "Renamed" }),
		},
		{
			label: "updateLookupTableTag",
			run: (t) =>
				updateLookupTableTag(SCOPE, {
					...revision(t),
					tag: `${t.tag}_renamed`,
				}),
		},
		{
			label: "addLookupColumn",
			run: (t) =>
				addLookupColumn(SCOPE, {
					...revision(t),
					column: { wireName: "extra", label: "Extra", dataType: "text" },
				}),
		},
		{
			label: "updateLookupColumnLabel",
			run: (t) =>
				updateLookupColumnLabel(SCOPE, {
					...revision(t),
					columnId: columnId(t, "name"),
					label: "District name",
				}),
		},
		{
			label: "updateLookupColumnWireName",
			run: (t) =>
				updateLookupColumnWireName(SCOPE, {
					...revision(t),
					columnId: columnId(t, "name"),
					wireName: "district_name",
				}),
		},
		{
			label: "moveLookupColumn",
			run: (t) =>
				moveLookupColumn(SCOPE, {
					...revision(t),
					columnId: columnId(t, "name"),
					toIndex: 1,
				}),
		},
		{
			label: "createLookupRow",
			run: (t) =>
				createLookupRow(SCOPE, {
					...revision(t),
					toIndex: 0,
					values: values([[columnId(t, "name"), "Gamma"]]),
				}),
		},
		{
			label: "updateLookupRow",
			run: (t) =>
				updateLookupRow(SCOPE, {
					...revision(t),
					rowId: t.rows[0].id,
					values: values([[columnId(t, "name"), "Changed"]]),
				}),
		},
		{
			label: "deleteLookupRow",
			run: (t) =>
				deleteLookupRow(SCOPE, { ...revision(t), rowId: t.rows[0].id }),
		},
		{
			label: "moveLookupRow",
			run: (t) =>
				moveLookupRow(SCOPE, {
					...revision(t),
					rowId: t.rows[0].id,
					toIndex: 1,
				}),
		},
		{
			label: "replaceLookupRows",
			run: (t) =>
				replaceLookupRows(SCOPE, {
					...revision(t),
					rows: [values([[columnId(t, "name"), "Only"]])],
				}),
		},
		{
			label: "governance remove-column",
			governance: true,
			run: (t) =>
				applyLookupSchemaGovernance(SCOPE, {
					kind: "remove-column",
					...revision(t),
					columnId: columnId(t, "count"),
				}),
		},
		{
			label: "governance retype-column",
			governance: true,
			run: (t) =>
				applyLookupSchemaGovernance(SCOPE, {
					kind: "retype-column",
					...revision(t),
					columnId: columnId(t, "count"),
					dataType: "int",
				}),
		},
		{ label: "batch name", run: inBatch({ name: "Renamed" }) },
		{
			label: "batch tag",
			run: (t) => inBatch({ tag: `${t.tag}_renamed` })(t),
		},
		{
			label: "batch add column",
			run: inBatch({
				columnOperations: [
					{
						kind: "add",
						key: "extra",
						column: { wireName: "extra", label: "Extra", dataType: "text" },
					},
				],
			}),
		},
		{
			label: "batch update column",
			run: (t) =>
				inBatch({
					columnOperations: [
						{ kind: "update", columnId: columnId(t, "name"), label: "Label" },
					],
				})(t),
		},
		{
			label: "batch move column",
			run: (t) =>
				inBatch({
					columnOperations: [
						{
							kind: "move",
							columnId: columnId(t, "name"),
							afterColumnId: columnId(t, "code"),
						},
					],
				})(t),
		},
		{
			label: "batch remove column",
			run: (t) =>
				inBatch({
					columnOperations: [
						{ kind: "remove", columnId: columnId(t, "count") },
					],
				})(t),
		},
		{
			label: "batch retype column",
			run: (t) =>
				inBatch({
					columnOperations: [
						{ kind: "retype", columnId: columnId(t, "count"), dataType: "int" },
					],
				})(t),
		},
		{
			label: "batch add row",
			run: (t) =>
				inBatch({
					rowOperations: [
						{
							kind: "add",
							key: "gamma",
							cells: [{ columnId: columnId(t, "name"), value: "Gamma" }],
						},
					],
				})(t),
		},
		{
			label: "batch update row",
			run: (t) =>
				inBatch({
					rowOperations: [
						{
							kind: "update",
							rowId: t.rows[0].id,
							cells: [{ columnId: columnId(t, "name"), value: "Changed" }],
						},
					],
				})(t),
		},
		{
			label: "batch move row",
			run: (t) =>
				inBatch({
					rowOperations: [
						{ kind: "move", rowId: t.rows[0].id, afterRowId: t.rows[1].id },
					],
				})(t),
		},
		{
			label: "batch remove row",
			run: (t) =>
				inBatch({ rowOperations: [{ kind: "remove", rowId: t.rows[0].id }] })(
					t,
				),
		},
		{
			label: "batch replace rows",
			run: (t) =>
				inBatch({
					replaceRows: [
						{
							key: "only",
							cells: [{ columnId: columnId(t, "name"), value: "Only" }],
						},
					],
				})(t),
		},
	];
}

async function projectRevision(): Promise<string> {
	return (await getLookupManifest(SCOPE)).projectRevision;
}

async function listen(
	body: (
		notifications: { projectId: string; revision: string }[],
	) => Promise<void>,
): Promise<void> {
	const listener = new Client({ connectionString: h.uri() });
	const notifications: { projectId: string; revision: string }[] = [];
	listener.on("notification", (notification: Notification) => {
		if (
			notification.channel === LOOKUP_STREAM_CHANNEL &&
			notification.payload
		) {
			notifications.push(JSON.parse(notification.payload));
		}
	});
	try {
		await listener.connect();
		await listener.query(`LISTEN ${LOOKUP_STREAM_CHANNEL}`);
		await body(notifications);
		await listener.query("SELECT 1");
	} finally {
		await listener.end();
	}
}

describe("the refusal every writer meets", () => {
	it("refuses each writer path of an author on a managed table and changes nothing", async () => {
		const table = await createManaged();
		const before = await projectRevision();
		for (const write of authorWrites()) {
			const error = await caught(write.run(table));
			if (write.governance) {
				expect(error, write.label).toBeInstanceOf(LookupSchemaGovernanceError);
			} else {
				expect(error, write.label).toBeInstanceOf(LookupError);
			}
			expect(error, write.label).toMatchObject({
				code: "managed_in_hq",
				message: `The lookup table districts is managed in CommCare HQ (${DOMAIN}), so Nova can't change it here. You can change it in CommCare HQ and refresh Nova's copy, or choose Manage in Nova on the table's page.`,
			});
			expect(await getLookupTable(SCOPE, table.id), write.label).toEqual(table);
			expect(await projectRevision(), write.label).toBe(before);
		}
	});

	it("lets every writer path through once the takeover pair is set", async () => {
		for (const [index, write] of authorWrites().entries()) {
			const table = await createManaged(`districts_${index}`);
			await takeOver(table.id);
			const current = await getLookupTable(SCOPE, table.id);
			await expect(write.run(current), write.label).resolves.toBeDefined();
		}
	});

	it("answers a stale revision on a managed table as managed, not as a conflict", async () => {
		const table = await createManaged();
		const error = await caught(
			updateLookupTableName(SCOPE, {
				tableId: table.id,
				expectedTableRevision: lookupTableRevision("0"),
				name: "Renamed",
			}),
		);
		expect(error).toMatchObject({ code: "managed_in_hq" });
	});

	it("deletes an unreferenced managed table and refuses a referenced one as referenced", async () => {
		const free = await createManaged("free_table");
		await applyLookupSchemaGovernance(SCOPE, {
			kind: "delete-table",
			tableId: free.id,
			expectedTableRevision: free.tableRevision,
		});
		const freeInBatch = await createManaged("free_in_batch");
		await inBatch({ delete: true })(freeInBatch);
		const listed = (await getLookupManifest(SCOPE)).tables.map((t) => t.id);
		expect(listed).not.toContain(free.id);
		expect(listed).not.toContain(freeInBatch.id);

		const read = await createManaged("read_table");
		const appId = await h.seedApp({
			id: "app-reads",
			project_id: SCOPE.projectId,
		});
		await h
			.db()
			.insertInto("lookup_table_references")
			.values({ project_id: SCOPE.projectId, table_id: read.id, app_id: appId })
			.execute();
		expect(
			await caught(
				applyLookupSchemaGovernance(SCOPE, {
					kind: "delete-table",
					tableId: read.id,
					expectedTableRevision: read.tableRevision,
				}),
			),
		).toMatchObject({ code: "referenced" });
		expect(await caught(inBatch({ delete: true })(read))).toMatchObject({
			code: "referenced",
		});
		expect(await getLookupTable(SCOPE, read.id)).toEqual(read);
	});
});

function lookupTableRevision(value: string) {
	return value as LookupTableSnapshot["tableRevision"];
}

describe("the create arm", () => {
	it("creates each table under the ids it is given, every column text, with its origin", async () => {
		const longField = "f".repeat(200);
		const content: ManagedLookupContent = {
			fields: ["name", longField],
			rows: [{ name: "Alpha", [longField]: "long" }, { name: "Beta" }],
		};
		const binding = bindingFor("long_fields", content.fields);
		const origin = originFor(content);
		await h
			.db()
			.transaction()
			.execute(async (tx) =>
				createManagedLookupTablesInTransaction(
					tx,
					await authorized(tx),
					[{ binding, name: "long_fields", content, origin }],
					AT,
				),
			);
		const table = await getLookupTable(SCOPE, binding.tableId);
		expect(table.columns).toEqual([
			{
				id: binding.columns.name,
				wireName: "name",
				label: "name",
				dataType: "text",
				index: "unobserved",
			},
			{
				id: binding.columns[longField],
				wireName: longField,
				label: "f".repeat(120),
				dataType: "text",
				index: "unobserved",
			},
		]);
		expect(table.rows.map((row) => row.values)).toEqual([
			values([
				[binding.columns.name, "Alpha"],
				[binding.columns[longField], "long"],
			]),
			values([[binding.columns.name, "Beta"]]),
		]);
		expect(table.hq).toEqual({
			server: "production",
			domain: DOMAIN,
			remoteId: "hq-table-1",
			managedBy: "commcare-hq",
			broughtInAt: AT.toISOString(),
			refreshedAt: AT.toISOString(),
			takenOverAt: null,
			takenOverBy: null,
			goneColumnIds: [],
		});
		const stored = await h
			.db()
			.selectFrom("lookup_tables")
			.select(["hq_canonical", "hq_brought_in_by", "hq_refreshed_by"])
			.where("id", "=", binding.tableId)
			.executeTakeFirstOrThrow();
		expect(stored).toEqual({
			hq_canonical: origin.canonical,
			hq_brought_in_by: SCOPE.actorId,
			hq_refreshed_by: SCOPE.actorId,
		});
		/* The manifest carries who manages the table, never the day of the
		 * last refresh nor the gone columns. */
		const entry = (await getLookupManifest(SCOPE)).tables[0];
		expect(entry.hq).toEqual({
			server: "production",
			domain: DOMAIN,
			remoteId: "hq-table-1",
			managedBy: "commcare-hq",
			broughtInAt: AT.toISOString(),
			takenOverAt: null,
			takenOverBy: null,
		});
	});

	it("binds a wide reference without representing its unreadable inventory as zero rows", async () => {
		const fields = Array.from({ length: 251 }, (_, i) => `column_${i}`);
		const content = { fields, rows: [] };
		const origin = originFor(content);
		const binding = bindingFor("wide_roster", fields);
		const canonical = {
			...origin.canonical,
			rowCount: null,
			source: {
				inventory: "unavailable",
				distribution: "assigned",
				indexEvidence: "unobserved",
			},
		};
		await h
			.db()
			.transaction()
			.execute(async (tx) =>
				createManagedLookupTablesInTransaction(
					tx,
					await authorized(tx),
					[
						{
							binding,
							name: "Roster",
							origin: { ...origin, canonical },
							content,
						},
					],
					AT,
				),
			);
		const snapshot = await getLookupTableWindow(SCOPE, binding.tableId);
		expect(snapshot.rowsUnavailable).toBe(true);
		expect(snapshot.columns.map((col) => col.id)).toEqual(
			fields.map((name) => binding.columns[name]),
		);
		await expect(getLookupTable(SCOPE, binding.tableId)).rejects.toMatchObject({
			code: "managed_in_hq",
		});
	});

	it("refuses a cell past one inline copy with its phrase, its size above the bound, and offers the paged refresh", async () => {
		const content: ManagedLookupContent = {
			fields: ["name"],
			rows: [{ name: "x".repeat(64 * 1024 + 1) }],
		};
		const before = await getLookupManifest(SCOPE);
		const error = await caught(
			h
				.db()
				.transaction()
				.execute(async (tx) =>
					createManagedLookupTablesInTransaction(
						tx,
						await authorized(tx),
						[
							{
								binding: bindingFor("wide_cells", content.fields),
								name: "wide_cells",
								content,
								origin: originFor(content),
							},
						],
						AT,
					),
				),
		);
		expect(error).toBeInstanceOf(LookupError);
		expect(error).toMatchObject({
			code: "storage_limit",
			message:
				"The lookup table wide_cells has a value of 64.1 KB in CommCare HQ, more than Nova copies in one read, so nothing was written. Nova reads a table this size in pages when you refresh it from Project data.",
		});
		expect(await getLookupManifest(SCOPE)).toEqual(before);
	});

	it("refuses a taken tag and keeps nothing of the call", async () => {
		await createLookupTable(SCOPE, {
			name: "Clinics",
			tag: "clinics",
			columns: [{ wireName: "name", label: "Name", dataType: "text" }],
		});
		const before = await getLookupManifest(SCOPE);
		const first = bindingFor("wards", CONTENT.fields);
		const error = await caught(
			h
				.db()
				.transaction()
				.execute(async (tx) =>
					createManagedLookupTablesInTransaction(
						tx,
						await authorized(tx),
						[
							{
								binding: first,
								name: "wards",
								content: CONTENT,
								origin: originFor(CONTENT),
							},
							{
								binding: bindingFor("clinics", CONTENT.fields),
								name: "clinics",
								content: CONTENT,
								origin: originFor(CONTENT),
							},
						],
						AT,
					),
				),
		);
		expect(error).toMatchObject({ code: "tag_taken" });
		expect(await getLookupManifest(SCOPE)).toEqual(before);
	});

	it("rolls back the tables and rows it wrote before a later table fails", async () => {
		const plain = await createLookupTable(SCOPE, {
			name: "Clinics",
			tag: "clinics",
			columns: [{ wireName: "name", label: "Name", dataType: "text" }],
		});
		const before = await getLookupManifest(SCOPE);
		const first = bindingFor("wards", CONTENT.fields);
		// The second table's id is the plain table's, which only its insert meets.
		const second = {
			...bindingFor("regions", CONTENT.fields),
			tableId: plain.id,
		};
		await caught(
			h
				.db()
				.transaction()
				.execute(async (tx) =>
					createManagedLookupTablesInTransaction(
						tx,
						await authorized(tx),
						[
							{
								binding: first,
								name: "wards",
								content: CONTENT,
								origin: originFor(CONTENT),
							},
							{
								binding: second,
								name: "regions",
								content: CONTENT,
								origin: originFor(CONTENT),
							},
						],
						AT,
					),
				),
		);
		expect(await getLookupManifest(SCOPE)).toEqual(before);
		const rows = await h
			.db()
			.selectFrom("lookup_rows")
			.select("id")
			.where("table_id", "=", first.tableId)
			.execute();
		expect(rows).toEqual([]);
	});

	it("advances the Project once and notifies once for three tables", async () => {
		const before = await projectRevision();
		await listen(async (notifications) => {
			const receipt = await h
				.db()
				.transaction()
				.execute(async (tx) =>
					createManagedLookupTablesInTransaction(
						tx,
						await authorized(tx),
						["wards", "regions", "zones"].map((tag) => ({
							binding: bindingFor(tag, CONTENT.fields),
							name: tag,
							content: CONTENT,
							origin: originFor(CONTENT),
						})),
						AT,
					),
				);
			expect(receipt.projectRevision).toBe(String(BigInt(before) + BigInt(1)));
			expect(receipt.tables).toHaveLength(3);
			await vi.waitFor(() => expect(notifications).toHaveLength(1));
			expect(notifications).toEqual([
				{ projectId: SCOPE.projectId, revision: receipt.projectRevision },
			]);
		});
	});
});

async function refresh(
	tableId: LookupTableId,
	content: ManagedLookupContent,
	mode: "refresh" | "adopt" = "refresh",
	newColumnIds?: Readonly<Record<string, LookupColumnId>>,
	remoteId?: string,
) {
	const base = {
		tableId,
		content,
		origin: originFor(content, remoteId),
		at: LATER,
		olderReadYields: true,
		...(newColumnIds === undefined ? {} : { newColumnIds }),
	};
	const input =
		mode === "adopt"
			? { ...base, mode, reviewed: await reviewedNow(tableId) }
			: { ...base, mode };
	return h
		.db()
		.transaction()
		.execute(async (tx) =>
			refreshManagedLookupTableInTransaction(tx, await authorized(tx), input),
		);
}

describe("the refresh arm", () => {
	it("binds a changed HQ definition during a missing inventory and recovers rows with their original identities", async () => {
		const content = {
			fields: ["code", "name"],
			rows: [{ code: "north", name: "North" }],
			rowDetails: [{ remoteId: "source-north" }],
		};
		const original = await createManaged("districts", content);
		const source = { fields: ["code", "region"], rows: [] };
		const origin = originFor(source);
		await h.withTransaction(async (tx) =>
			refreshManagedLookupTableInTransaction(tx, await authorized(tx), {
				mode: "refresh",
				tableId: original.id,
				at: LATER,
				olderReadYields: true,
				content: source,
				origin: {
					...origin,
					canonical: {
						...origin.canonical,
						rowCount: null,
						source: {
							inventory: "unavailable",
							distribution: "global",
							indexEvidence: "unobserved",
						},
					},
				},
			}),
		);
		const partial = await getLookupTableWindow(SCOPE, original.id);
		expect(partial.rowsUnavailable).toBe(true);
		const added = partial.columns.find((c) => c.wireName === "region");
		if (!added) throw new Error("Missing the new source field");
		expect(partial.hq?.goneColumnIds).toContain(columnId(original, "name"));
		const stored = await h
			.db()
			.selectFrom("lookup_rows")
			.select(["id", "values"])
			.where("table_id", "=", original.id)
			.execute();
		expect(stored).toEqual([
			{ id: original.rows[0].id, values: original.rows[0].values },
		]);
		await refresh(original.id, {
			...source,
			rows: [{ code: "north", region: "Tanga" }],
			rowDetails: content.rowDetails,
		});
		const recovered = await getLookupTable(SCOPE, original.id);
		expect(recovered.rows.map((row) => [row.id, row.values])).toEqual([
			[
				original.rows[0].id,
				{ [columnId(original, "code")]: "north", [added.id]: "Tanga" },
			],
		]);
	});

	it("binds row attributes and repeated properties by owner and refreshes rows by source identity", async () => {
		const content = {
			fields: ["label"],
			attributes: ["lang"],
			fieldDetails: {
				label: { repeated: true, index: "unobserved", properties: ["lang"] },
			},
			rows: [{}, {}],
			rowDetails: [
				{
					remoteId: "one",
					sortKey: 0,
					attributes: { lang: "x" },
					occurrences: { label: [{ text: " 007", properties: { lang: "y" } }] },
				},
				{
					remoteId: "two",
					sortKey: 7,
					attributes: { lang: "z" },
					occurrences: { label: [] },
				},
			],
		} satisfies ManagedLookupContent;
		const table = await createManaged("catalog", content);
		const col = table.columns[0];
		const prop = col.properties?.[0]?.id;
		const attr = table.attributes?.[0]?.id;
		if (!prop || !attr) throw new Error("The source details were not stored.");
		expect(prop).not.toBe(attr);
		expect(table.rows[0].attributes).toEqual({ [attr]: "x" });
		expect(table.rows[0].occurrences).toEqual({
			[col.id]: [{ text: " 007", properties: { [prop]: "y" } }],
		});
		const change = await refresh(table.id, {
			...content,
			rowDetails: [
				{ ...content.rowDetails[1], sortKey: 0 },
				{ ...content.rowDetails[0], remoteId: "replacement", sortKey: 7 },
			],
		});
		expect(change.changed).toBe("rows");
		expect(change.definitionRevision).toBe(table.definitionRevision);
		const after = await getLookupTable(SCOPE, table.id);
		expect(after.rows[0].id).toBe(table.rows[1].id);
		expect(after.rows[1].id).not.toBe(table.rows[0].id);
		expect(after.attributes).toEqual(table.attributes);
		expect(after.columns).toEqual(table.columns);
		await expect(
			refresh(table.id, {
				...content,
				fields: [],
				fieldDetails: {},
				rowDetails: [
					{ remoteId: "one", attributes: {} },
					{ remoteId: "two", attributes: { lang: "" } },
				],
			}),
		).rejects.toMatchObject({ code: "invalid_input" });
		expect((await getLookupTable(SCOPE, table.id)).rowsRevision).toBe(
			after.rowsRevision,
		);
	});
	it("stamps the refresh and advances nothing when CommCare HQ's table is as it was, leaving every byte of the manifest", async () => {
		const table = await createManaged();
		const manifest = JSON.stringify(await getLookupManifest(SCOPE));
		const receipt = await refresh(table.id, CONTENT);
		expect(receipt).toMatchObject({
			changed: "nothing",
			tableRevision: table.tableRevision,
		});
		const after = await getLookupTable(SCOPE, table.id);
		expect(after.hq?.refreshedAt).toBe(LATER.toISOString());
		expect({ ...after, hq: undefined }).toEqual({ ...table, hq: undefined });
		/* One revision's manifest never changes: every open page holds these
		 * bytes for it, and a frame that differs at the same revision is a
		 * corrupt one to them. */
		expect(JSON.stringify(await getLookupManifest(SCOPE))).toBe(manifest);
	});

	it("stores CommCare HQ's moved digest and leaves every byte of the manifest where the copy is as it was", async () => {
		const table = await createManaged();
		const manifest = JSON.stringify(await getLookupManifest(SCOPE));
		const origin = {
			...originFor(CONTENT),
			canonical: { ...originFor(CONTENT).canonical, digest: "b".repeat(64) },
		};
		const receipt = await h
			.db()
			.transaction()
			.execute(async (tx) =>
				refreshManagedLookupTableInTransaction(tx, await authorized(tx), {
					tableId: table.id,
					content: CONTENT,
					origin,
					at: LATER,
					mode: "refresh",
					olderReadYields: true,
				}),
			);
		expect(receipt).toMatchObject({
			changed: "nothing",
			tableRevision: table.tableRevision,
		});
		const stored = await h
			.db()
			.selectFrom("lookup_tables")
			.select("hq_canonical")
			.where("id", "=", table.id)
			.executeTakeFirstOrThrow();
		expect(stored.hq_canonical).toMatchObject({ digest: "b".repeat(64) });
		expect(JSON.stringify(await getLookupManifest(SCOPE))).toBe(manifest);
	});

	it("changes the definition, and tells every open page, when only which columns read as gone moves", async () => {
		const empty: ManagedLookupContent = { fields: FIELDS, rows: [] };
		const table = await createManaged("districts", empty);
		const appId = await h.seedApp({
			id: "app-reads-count",
			project_id: SCOPE.projectId,
		});
		await h
			.db()
			.insertInto("lookup_table_references")
			.values({
				project_id: SCOPE.projectId,
				table_id: table.id,
				app_id: appId,
			})
			.execute();
		await h
			.db()
			.insertInto("lookup_column_references")
			.values({
				project_id: SCOPE.projectId,
				table_id: table.id,
				column_id: columnId(table, "count"),
				app_id: appId,
			})
			.execute();
		const entryOf = async () =>
			(await getLookupManifest(SCOPE)).tables.find(
				(entry) => entry.id === table.id,
			);

		/* CommCare HQ drops the last field: the column an app reads stays where
		 * it stood and no row changes, so only the gone set moves. */
		const seen: { dropped?: Awaited<ReturnType<typeof refresh>> } = {};
		await listen(async (notifications) => {
			const receipt = await refresh(table.id, {
				fields: ["name", "code"],
				rows: [],
			});
			seen.dropped = receipt;
			expect(receipt).toMatchObject({
				changed: "definition",
				addedColumns: [],
				removedColumns: [],
				keptGoneColumns: [{ id: columnId(table, "count"), wireName: "count" }],
				rowsRevision: table.rowsRevision,
			});
			expect(receipt.definitionRevision).toBe(await projectRevision());
			expect(receipt.definitionRevision).not.toBe(table.definitionRevision);
			await vi.waitFor(() => expect(notifications).toHaveLength(1));
			expect(notifications).toEqual([
				{ projectId: SCOPE.projectId, revision: receipt.definitionRevision },
			]);
		});
		const { dropped } = seen;
		if (dropped === undefined) throw new Error("The refresh did not answer.");
		expect((await entryOf())?.tableRevision).toBe(dropped.tableRevision);
		expect((await getLookupTable(SCOPE, table.id)).hq?.goneColumnIds).toEqual([
			columnId(table, "count"),
		]);

		/* The field comes back in CommCare HQ: its column matches it by wire
		 * name, in place, and the badge it carried goes. */
		const back = await refresh(table.id, empty);
		expect(back).toMatchObject({ changed: "definition", keptGoneColumns: [] });
		expect(back.definitionRevision).toBe(await projectRevision());
		expect(BigInt(back.definitionRevision)).toBeGreaterThan(
			BigInt(dropped.definitionRevision),
		);
		expect((await entryOf())?.tableRevision).toBe(back.tableRevision);
		expect((await getLookupTable(SCOPE, table.id)).hq?.goneColumnIds).toEqual(
			[],
		);
	});

	it("mints a column for a new field named like an object's own members", async () => {
		const table = await createManaged();
		const content: ManagedLookupContent = {
			fields: [...CONTENT.fields, "constructor", "toString", "__proto__"],
			rows: [{ name: "Alpha", constructor: "c", toString: "t" }],
		};
		const receipt = await refresh(table.id, content);
		expect(receipt.changed).toBe("definition");
		expect(receipt.addedColumns.map((column) => column.wireName)).toEqual([
			"constructor",
			"toString",
			"__proto__",
		]);
		for (const column of receipt.addedColumns) {
			expect(lookupColumnIdSchema.safeParse(column.id).success).toBe(true);
		}
		const after = await getLookupTable(SCOPE, table.id);
		expect(after.columns.map((column) => column.wireName)).toEqual(
			content.fields,
		);
		const byWireName = new Map(
			receipt.addedColumns.map((column) => [column.wireName, column.id]),
		);
		expect(after.rows.map((row) => row.values)).toEqual([
			values([
				[columnId(table, "name"), "Alpha"],
				[byWireName.get("constructor") as LookupColumnId, "c"],
				[byWireName.get("toString") as LookupColumnId, "t"],
			]),
		]);
	});

	it("refuses a cell past one inline copy with its phrase before any column is written", async () => {
		const table = await createManaged();
		const content: ManagedLookupContent = {
			fields: [...CONTENT.fields, "notes"],
			rows: [{ name: "Alpha", notes: "x".repeat(64 * 1024 + 1) }],
		};
		const error = await caught(refresh(table.id, content));
		expect(error).toBeInstanceOf(LookupError);
		expect(error).toMatchObject({
			code: "storage_limit",
			message:
				"The lookup table districts has a value of 64.1 KB in CommCare HQ, more than Nova copies in one read, so nothing was written. Nova reads a table this size in pages when you refresh it from Project data.",
		});
		expect(await getLookupTable(SCOPE, table.id)).toEqual(table);
	});

	it("reports no gone column on a table Nova manages, whatever its columns became", async () => {
		const table = await createManaged();
		await takeOver(table.id);
		const added = await addLookupColumn(SCOPE, {
			tableId: table.id,
			expectedTableRevision: (await getLookupTable(SCOPE, table.id))
				.tableRevision,
			column: { wireName: "notes", label: "Notes", dataType: "text" },
		});
		await updateLookupColumnWireName(SCOPE, {
			tableId: table.id,
			expectedTableRevision: added.tableRevision,
			columnId: columnId(table, "code"),
			wireName: "district_code",
		});
		const after = await getLookupTable(SCOPE, table.id);
		expect(after.columns.map((column) => column.wireName)).toEqual([
			"name",
			"district_code",
			"count",
			"notes",
		]);
		expect(after.hq).toMatchObject({ managedBy: "nova", goneColumnIds: [] });
	});

	it("advances the rows revision alone where only rows changed", async () => {
		const table = await createManaged();
		const changed: ManagedLookupContent = {
			fields: CONTENT.fields,
			rows: [{ name: "Alpha", code: "009" }, { name: "Delta" }],
		};
		const receipt = await refresh(table.id, changed);
		expect(receipt.changed).toBe("rows");
		expect(receipt.definitionRevision).toBe(table.definitionRevision);
		expect(receipt.rowsRevision).toBe(await projectRevision());
		const after = await getLookupTable(SCOPE, table.id);
		expect(after.rows.map((row) => row.values)).toEqual([
			values([
				[columnId(table, "name"), "Alpha"],
				[columnId(table, "code"), "009"],
			]),
			values([[columnId(table, "name"), "Delta"]]),
		]);
	});

	it("adds a column for a new field under the id it is given", async () => {
		const table = await createManaged();
		const given = lookupColumnIdSchema.parse(v7());
		const content: ManagedLookupContent = {
			fields: [...CONTENT.fields, "region"],
			rows: CONTENT.rows,
		};
		const receipt = await refresh(table.id, content, "refresh", {
			region: given,
		});
		expect(receipt.changed).toBe("definition");
		expect(receipt.addedColumns).toEqual([{ id: given, wireName: "region" }]);
		const after = await getLookupTable(SCOPE, table.id);
		expect(after.columns.map((column) => [column.id, column.dataType])).toEqual(
			[...table.columns.map((column) => [column.id, "text"]), [given, "text"]],
		);
	});

	it("removes the column of a field CommCare HQ dropped when nothing reads it", async () => {
		const table = await createManaged();
		const content: ManagedLookupContent = {
			fields: ["name", "code"],
			rows: CONTENT.rows,
		};
		const receipt = await refresh(table.id, content);
		expect(receipt).toMatchObject({
			changed: "definition",
			removedColumns: ["count"],
			keptGoneColumns: [],
		});
		const after = await getLookupTable(SCOPE, table.id);
		expect(after.columns.map((column) => column.wireName)).toEqual([
			"name",
			"code",
		]);
		expect(after.hq?.goneColumnIds).toEqual([]);
	});

	it("keeps, empty and last, a dropped column an app still reads, and names the app", async () => {
		const table = await createManaged();
		const appId = await h.seedApp({
			id: "app-reads",
			project_id: SCOPE.projectId,
		});
		await h
			.db()
			.insertInto("lookup_table_references")
			.values({
				project_id: SCOPE.projectId,
				table_id: table.id,
				app_id: appId,
			})
			.execute();
		await h
			.db()
			.insertInto("lookup_column_references")
			.values({
				project_id: SCOPE.projectId,
				table_id: table.id,
				column_id: columnId(table, "code"),
				app_id: appId,
			})
			.execute();
		const content: ManagedLookupContent = {
			fields: ["count", "name", "district·code"],
			rows: [{ name: "Alpha", count: "3", district·code: "new" }],
		};
		const receipt = await refresh(table.id, content);
		expect(receipt.keptGoneColumns).toEqual([
			{
				id: columnId(table, "code"),
				wireName: "code",
				apps: [{ appId, appName: expect.any(String), deleted: false }],
			},
		]);
		const after = await getLookupTable(SCOPE, table.id);
		expect(after.columns.map((column) => column.wireName)).toEqual([
			"count",
			"name",
			"district·code",
			"code",
		]);
		expect(after.rows.map((row) => row.values)).toEqual([
			values([
				[columnId(table, "count"), "3"],
				[columnId(table, "name"), "Alpha"],
				[columnId(after, "district·code"), "new"],
			]),
		]);
		expect(columnId(after, "code")).toEqual(columnId(table, "code"));
		expect(after.hq?.goneColumnIds).toEqual([columnId(table, "code")]);
	});

	it("makes a plain table CommCare HQ's copy in adopt mode", async () => {
		const plain = await createLookupTable(SCOPE, {
			name: "Districts",
			tag: "districts",
			columns: FIELDS.map((wireName) => ({
				wireName,
				label: wireName,
				dataType: "text" as const,
			})),
		});
		const receipt = await refresh(plain.id, CONTENT, "adopt");
		expect(receipt.changed).toBe("definition");
		const after = await getLookupTable(SCOPE, plain.id);
		expect(after.hq).toMatchObject({
			managedBy: "commcare-hq",
			domain: DOMAIN,
			broughtInAt: LATER.toISOString(),
			refreshedAt: LATER.toISOString(),
		});
	});

	it("clears a takeover in adopt mode and keeps when the table came in", async () => {
		const table = await createManaged();
		await takeOver(table.id);
		const before = await getLookupTable(SCOPE, table.id);
		expect(before.hq?.managedBy).toBe("nova");
		const receipt = await refresh(table.id, CONTENT, "adopt");
		expect(receipt.changed).toBe("definition");
		expect(receipt.definitionRevision).toBe(await projectRevision());
		const after = await getLookupTable(SCOPE, table.id);
		expect(after.hq).toMatchObject({
			managedBy: "commcare-hq",
			takenOverAt: null,
			takenOverBy: null,
			broughtInAt: AT.toISOString(),
		});
		expect(after.rows.map((row) => row.values)).toEqual(
			before.rows.map((row) => row.values),
		);
	});

	it("sets typed columns to text in adopt mode and holds CommCare HQ's strings as they stand", async () => {
		const plain = await createLookupTable(SCOPE, {
			name: "Facilities",
			tag: "facilities",
			columns: [
				{ wireName: "name", label: "Name", dataType: "text" },
				{ wireName: "rank", label: "Rank", dataType: "int" },
				{ wireName: "price", label: "Price", dataType: "decimal" },
				{ wireName: "opened", label: "Opened", dataType: "date" },
			],
		});
		const rank = columnId(plain, "rank");
		await createLookupRow(SCOPE, {
			tableId: plain.id,
			expectedTableRevision: plain.tableRevision,
			toIndex: 0,
			values: values([
				[columnId(plain, "name"), "Alpha"],
				[rank, 7],
				[columnId(plain, "price"), 1.5],
				[columnId(plain, "opened"), "2026-01-02"],
			]),
		});
		const appId = await h.seedApp({
			id: "app-reads",
			project_id: SCOPE.projectId,
		});
		await h
			.db()
			.insertInto("lookup_table_references")
			.values({
				project_id: SCOPE.projectId,
				table_id: plain.id,
				app_id: appId,
			})
			.execute();
		await h
			.db()
			.insertInto("lookup_column_references")
			.values({
				project_id: SCOPE.projectId,
				table_id: plain.id,
				column_id: rank,
				app_id: appId,
			})
			.execute();
		const content: ManagedLookupContent = {
			fields: ["name", "rank", "price", "opened"],
			rows: [
				{ name: "Alpha", rank: "007", price: "1.50", opened: "2026-01-02" },
			],
		};
		await refresh(plain.id, content, "adopt");
		const after = await getLookupTable(SCOPE, plain.id);
		expect(after.columns.map((column) => [column.id, column.dataType])).toEqual(
			plain.columns.map((column) => [column.id, "text"]),
		);
		expect(after.rows.map((row) => row.values)).toEqual([
			values([
				[columnId(plain, "name"), "Alpha"],
				[rank, "007"],
				[columnId(plain, "price"), "1.50"],
				[columnId(plain, "opened"), "2026-01-02"],
			]),
		]);
		const edges = await h
			.db()
			.selectFrom("lookup_column_references")
			.select("column_id")
			.where("table_id", "=", plain.id)
			.execute();
		expect(edges).toEqual([{ column_id: rank }]);
		const fixtureData = await getLookupFixtureData(SCOPE, [plain.id]);
		const fixtures = buildLookupFixtures(
			lookupWireNaming(fixtureData.definitions),
			fixtureData.rowsByTable,
		);
		expect(fixtures.fixtures[0].xml).toContain("<rank>007</rank>");
	});

	it("stamps the definition in adopt mode when columns and rows are already equal", async () => {
		const table = await createManaged();
		await takeOver(table.id);
		const receipt = await refresh(table.id, CONTENT, "adopt");
		expect(receipt.rowsRevision).toBe(table.rowsRevision);
		expect(receipt.definitionRevision).not.toBe(table.definitionRevision);
		expect(receipt.definitionRevision).toBe(await projectRevision());
	});

	it("refuses a refresh of a table taken over meanwhile as a conflict", async () => {
		const table = await createManaged();
		await takeOver(table.id);
		const before = await getLookupTable(SCOPE, table.id);
		expect(await caught(refresh(table.id, CONTENT))).toMatchObject({
			code: "conflict",
		});
		expect(await getLookupTable(SCOPE, table.id)).toEqual(before);
	});

	it("holds an author's row update at the lock and refuses it once the hand-back commits", async () => {
		const table = await createManaged();
		await takeOver(table.id);
		const loaded = await getLookupTable(SCOPE, table.id);
		let release: () => void = () => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		let adopted: () => void = () => {};
		const adoptedSignal = new Promise<void>((resolve) => {
			adopted = resolve;
		});
		const reviewed = await reviewedNow(table.id);
		const handBack = h
			.db()
			.transaction()
			.execute(async (tx) => {
				const receipt = await refreshManagedLookupTableInTransaction(
					tx,
					await authorized(tx),
					{
						tableId: table.id,
						content: CONTENT,
						origin: originFor(CONTENT),
						at: LATER,
						mode: "adopt",
						reviewed,
						olderReadYields: true,
					},
				);
				adopted();
				await released;
				return receipt;
			});
		let update: Promise<unknown> | undefined;
		try {
			await adoptedSignal;
			update = updateLookupRow(SCOPE, {
				tableId: table.id,
				expectedTableRevision: loaded.tableRevision,
				rowId: loaded.rows[0].id,
				values: values([[columnId(loaded, "name"), "Edited in a second tab"]]),
			});
			const blocked = update.catch(() => undefined);
			await vi.waitFor(async () => {
				const waiting = await sql<{ count: number }>`
					SELECT count(*)::integer AS count FROM pg_stat_activity
					WHERE datname = current_database() AND wait_event_type = 'Lock'
				`.execute(h.db());
				expect(waiting.rows[0]?.count).toBeGreaterThan(0);
			});
			release();
			await handBack;
			await blocked;
			expect(await caught(update)).toMatchObject({ code: "managed_in_hq" });
		} finally {
			release();
			await handBack.catch(() => undefined);
			await update?.catch(() => undefined);
		}
		const after = await getLookupTable(SCOPE, table.id);
		expect(after.rows.map((row) => row.values)).toEqual(
			loaded.rows.map((row) => row.values),
		);
	});
});

describe("the two CHECKs", () => {
	it("refuses an origin stored in part and a takeover with no origin", async () => {
		const plain = await createLookupTable(SCOPE, {
			name: "Clinics",
			tag: "clinics",
			columns: [{ wireName: "name", label: "Name", dataType: "text" }],
		});
		expect(
			await caught(
				h
					.db()
					.updateTable("lookup_tables")
					.set({ hq_server: "production", hq_domain: DOMAIN })
					.where("id", "=", plain.id)
					.execute(),
			),
		).toMatchObject({ constraint: "lookup_tables_hq_origin_whole" });
		expect(
			await caught(
				h
					.db()
					.updateTable("lookup_tables")
					.set({ hq_taken_over_at: LATER, hq_taken_over_by: SCOPE.actorId })
					.where("id", "=", plain.id)
					.execute(),
			),
		).toMatchObject({ constraint: "lookup_tables_hq_takeover_attributed" });
	});
});

describe("a refresh whose read of CommCare HQ began before the copy's last write", () => {
	/* No lock spans a read of CommCare HQ, so refresh A can read at T1, refresh
	 * B read at T2 and commit, and A commit after it. */
	const T1 = new Date("2026-11-01T12:00:00.000Z");
	const NEWER: ManagedLookupContent = {
		fields: FIELDS,
		rows: [{ name: "Gamma", code: "003" }],
	};
	const OLDER: ManagedLookupContent = {
		fields: FIELDS,
		rows: [{ name: "Alpha", code: "001" }],
	};

	async function refreshAt(
		tableId: LookupTableId,
		content: ManagedLookupContent,
		at: Date,
		mode: "refresh" | "adopt" = "refresh",
	) {
		const base = {
			tableId,
			content,
			origin: originFor(content),
			at,
			olderReadYields: true,
		};
		const input =
			mode === "adopt"
				? { ...base, mode, reviewed: await reviewedNow(tableId) }
				: { ...base, mode };
		return h
			.db()
			.transaction()
			.execute(async (tx) =>
				refreshManagedLookupTableInTransaction(tx, await authorized(tx), input),
			);
	}

	it("writes nothing over the newer read and keeps its date", async () => {
		const table = await createManaged();
		expect((await refreshAt(table.id, NEWER, LATER)).changed).toBe("rows");
		const after = await getLookupTable(SCOPE, table.id);
		const manifest = JSON.stringify(await getLookupManifest(SCOPE));

		const receipt = await refreshAt(table.id, OLDER, T1);
		expect(receipt).toMatchObject({
			changed: "superseded",
			tableRevision: after.tableRevision,
		});
		const now = await getLookupTable(SCOPE, table.id);
		expect(now.rows.map((row) => row.values)).toEqual(
			after.rows.map((row) => row.values),
		);
		expect(now.hq?.refreshedAt).toBe(LATER.toISOString());
		expect(JSON.stringify(await getLookupManifest(SCOPE))).toBe(manifest);
	});

	it("writes nothing over a hand-back recorded since", async () => {
		const table = await createManaged();
		await takeOver(table.id);
		// The hand-back, reading CommCare HQ after the takeover.
		const handedBackAt = new Date(LATER.getTime() + 60_000);
		expect(
			(await refreshAt(table.id, NEWER, handedBackAt, "adopt")).changed,
		).not.toBe("superseded");
		const after = await getLookupTable(SCOPE, table.id);
		// A second hand-back whose read began before the first one's.
		const receipt = await refreshAt(table.id, OLDER, LATER, "adopt");
		expect(receipt.changed).toBe("superseded");
		const now = await getLookupTable(SCOPE, table.id);
		expect(now.rows).toEqual(after.rows);
		expect(now.hq).toMatchObject({
			managedBy: "commcare-hq",
			refreshedAt: handedBackAt.toISOString(),
		});
	});

	it("refuses a hand-back whose read began before someone chose Manage in Nova", async () => {
		const table = await createManaged();
		await takeOver(table.id); // taken over at LATER
		const before = await getLookupTable(SCOPE, table.id);
		await expect(refreshAt(table.id, NEWER, T1, "adopt")).rejects.toMatchObject(
			{ code: "conflict", message: HAND_BACK_OVERTAKEN },
		);
		const now = await getLookupTable(SCOPE, table.id);
		expect(now.hq).toMatchObject({ managedBy: "nova" });
		expect(now.rows).toEqual(before.rows);
	});
});

describe("the lookup write contract", () => {
	const EDITOR = { projectId: SCOPE.projectId, actorId: "managed-editor" };

	it("reads the member's role on the write's own transaction: a scope built before the member left writes nothing", async () => {
		const table = await createLookupTable(SCOPE, {
			name: "Plain",
			tag: "plain_contract",
			columns: [{ wireName: "code", label: "Code", dataType: "text" }],
		});
		/* The scope still says owner, as one a request built before the removal does. */
		await sql`DELETE FROM auth_member WHERE "userId" = ${SCOPE.actorId}`.execute(
			h.db(),
		);
		const refused = await caught(
			createLookupRow(SCOPE, {
				tableId: table.id,
				expectedTableRevision: table.tableRevision,
				toIndex: 0,
				values: values([[table.columns[0].id, "001"]]),
			}),
		);
		expect(refused).toBeInstanceOf(LookupAuthorityError);
		expect(refused).toMatchObject({
			code: "not_found",
			standing: "not-a-member",
		});
		expect(
			await caught(
				applyLookupSchemaGovernance(SCOPE, {
					kind: "delete-table",
					tableId: table.id,
					expectedTableRevision: table.tableRevision,
				}),
			),
		).toMatchObject({ code: "not_found" });
		await h.seedProjectMember(SCOPE.actorId, SCOPE.projectId, "owner");
		expect(await getLookupTable(SCOPE, table.id)).toEqual(table);
	});

	it("refuses an adoption and a takeover by a member who can only edit, inside the writer", async () => {
		await h.seedProjectMember(EDITOR.actorId, EDITOR.projectId, "editor");
		const plain = await createLookupTable(SCOPE, {
			name: "Plain",
			tag: "plain_adopt",
			columns: [{ wireName: "name", label: "Name", dataType: "text" }],
		});
		const reviewed = await reviewedNow(plain.id);
		const adopt = await caught(
			h
				.db()
				.transaction()
				.execute(async (tx) =>
					refreshManagedLookupTableInTransaction(
						tx,
						await authorized(tx, "edit", EDITOR),
						{
							tableId: plain.id,
							content: CONTENT,
							origin: originFor(CONTENT),
							at: LATER,
							mode: "adopt",
							reviewed,
							olderReadYields: true,
						},
					),
				),
		);
		expect(adopt).toMatchObject({
			standing: "below-capability",
			capability: "delete",
		});
		expect(await getLookupTable(SCOPE, plain.id)).toEqual(plain);

		const managed = await createManaged("managed_takeover");
		const takeover = await caught(
			h
				.db()
				.transaction()
				.execute(async (tx) =>
					takeOverManagedLookupTableInTransaction(
						tx,
						await authorized(tx, "edit", EDITOR),
						managed.id,
						await reviewedNow(managed.id),
						LATER,
					),
				),
		);
		expect(takeover).toMatchObject({ standing: "below-capability" });
		expect(await getLookupTable(SCOPE, managed.id)).toEqual(managed);
	});

	it("refuses an authority read on another transaction", async () => {
		const table = await createManaged("other_transaction");
		const stale = await h
			.db()
			.transaction()
			.execute((tx) => authorized(tx));
		await expect(
			h
				.db()
				.transaction()
				.execute((tx) =>
					refreshManagedLookupTableInTransaction(tx, stale, {
						tableId: table.id,
						content: CONTENT,
						origin: originFor(CONTENT),
						at: LATER,
						mode: "refresh",
						olderReadYields: true,
					}),
				),
		).rejects.toThrow(/authority read on another transaction/);
	});

	it("holds an adoption to the apps that read the table when it was reviewed", async () => {
		const plain = await createLookupTable(SCOPE, {
			name: "Plain",
			tag: "plain_readers",
			columns: [{ wireName: "name", label: "Name", dataType: "text" }],
		});
		const reviewed = await reviewedNow(plain.id);
		expect(reviewed.readerAppIds).toEqual([]);
		/* An app starts reading the table: no revision of the table moves. */
		const appId = await h.seedApp({
			id: "app-new-reader",
			project_id: SCOPE.projectId,
		});
		await h
			.db()
			.insertInto("lookup_table_references")
			.values({
				project_id: SCOPE.projectId,
				table_id: plain.id,
				app_id: appId,
			})
			.execute();
		const adopt = (held: ManagedTableReviewed) =>
			h
				.db()
				.transaction()
				.execute(async (tx) =>
					refreshManagedLookupTableInTransaction(tx, await authorized(tx), {
						tableId: plain.id,
						content: CONTENT,
						origin: originFor(CONTENT),
						at: LATER,
						mode: "adopt",
						reviewed: held,
						olderReadYields: true,
					}),
				);
		const moved = await caught(adopt(reviewed));
		expect(moved).toBeInstanceOf(LookupReviewMovedError);
		expect(moved).toMatchObject({ code: "conflict" });
		expect(await getLookupTable(SCOPE, plain.id)).toEqual(plain);
		const now = await reviewedNow(plain.id);
		expect(now.readerAppIds).toEqual([appId]);
		expect((await adopt(now)).changed).toBe("definition");
	});

	it("keeps an app commit from adding a reader until the adoption holding the table's lock commits", async () => {
		const plain = await createLookupTable(SCOPE, {
			name: "Plain",
			tag: "plain_lock",
			columns: [{ wireName: "name", label: "Name", dataType: "text" }],
		});
		const appId = await h.seedApp({
			id: "app-waits",
			project_id: SCOPE.projectId,
		});
		const reviewed = await reviewedNow(plain.id);
		const adopted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const adoption = h
			.db()
			.transaction()
			.execute(async (tx) => {
				await refreshManagedLookupTableInTransaction(tx, await authorized(tx), {
					tableId: plain.id,
					content: CONTENT,
					origin: originFor(CONTENT),
					at: LATER,
					mode: "adopt",
					reviewed,
					olderReadYields: true,
				});
				adopted.resolve();
				await release.promise;
			});
		let edges: Promise<void> | undefined;
		try {
			await adopted.promise;
			let landed = false;
			edges = h
				.db()
				.transaction()
				.execute((tx) =>
					replaceLookupReferenceEdges(tx, {
						appId,
						projectId: SCOPE.projectId,
						targets: { tableIds: [plain.id], columnTargets: [] },
					}),
				)
				.then(() => {
					landed = true;
				});
			await vi.waitFor(async () => {
				const waiting = await sql<{ count: number }>`
					SELECT count(*)::integer AS count FROM pg_stat_activity
					WHERE datname = current_database() AND wait_event_type = 'Lock'
				`.execute(h.db());
				expect(waiting.rows[0]?.count).toBeGreaterThan(0);
			});
			expect(landed).toBe(false);
			release.resolve();
			await adoption;
			await edges;
			expect(landed).toBe(true);
		} finally {
			release.resolve();
			await adoption.catch(() => undefined);
			await edges?.catch(() => undefined);
		}
		expect((await reviewedNow(plain.id)).readerAppIds).toEqual([appId]);
		expect((await getLookupTable(SCOPE, plain.id)).hq?.managedBy).toBe(
			"commcare-hq",
		);
	});

	it("refreshes a scalar field read by an app when HQ adds details to its one value", async () => {
		const source = await createManaged("source_village", {
			fields: ["name"],
			rows: [{ name: "Mbeya" }],
			rowDetails: [{ remoteId: "village-one", sortKey: 0 }],
		});
		const column = columnId(source, "name");
		const appId = await h.seedApp({
			owner: SCOPE.actorId,
			project_id: SCOPE.projectId,
		});
		await h.withTransaction((tx) =>
			replaceLookupReferenceEdges(tx, {
				appId,
				projectId: SCOPE.projectId,
				targets: {
					tableIds: [source.id],
					columnTargets: [{ tableId: source.id, columnId: column }],
				},
			}),
		);
		const incoming = managedLookupContentOf(
			{
				id: "hq-table-1",
				tag: source.tag,
				isGlobal: true,
				fields: ["name"],
				fieldProperties: { name: [] },
				itemAttributes: [],
			},
			[
				{
					id: "village-one",
					sortKey: 0,
					fields: {
						name: [{ value: "Mbeya", properties: { zone: "valley" } }],
						old_name: [
							{ value: "Old Mbeya", properties: { spelling: "kept" } },
						],
					},
					itemAttributes: { old_area: "northern valley" },
				},
			],
		);
		expect(await refresh(source.id, incoming)).toMatchObject({
			changed: "definition",
		});
		const data = await getLookupFixtureData(SCOPE, [source.id]);
		const wire = lookupWireNaming(data.definitions).tableFor(source.id);
		const [row] = data.rowsByTable.get(source.id) ?? [];
		expect(row?.id).toBe(source.rows[0].id);
		expect(workerFixtureRow(wire, row).children).toEqual([
			{ name: "name", value: "Mbeya", attributes: { zone: "valley" } },
		]);
		expect(wire.columns).toMatchObject([{ id: column, repeated: true }]);
		expect(row?.dormant).toBeUndefined();
		const stored = await h
			.db()
			.selectFrom("lookup_rows")
			.select("content")
			.where("table_id", "=", source.id)
			.where("id", "=", row.id)
			.executeTakeFirstOrThrow();
		expect(stored.content).toMatchObject({
			dormant: {
				attributes: { old_area: "northern valley" },
				fields: {
					old_name: [{ value: "Old Mbeya", properties: { spelling: "kept" } }],
				},
			},
		});
	});

	it("keeps repeated physical declarations on takeover and renames their shared column", async () => {
		const content: ManagedLookupContent = {
			fields: ["code", "name"],
			attributes: ["region"],
			fieldDetails: {
				name: { repeated: true, index: "unobserved", properties: ["lang"] },
			},
			rows: [{ code: "001" }],
			rowDetails: [
				{
					remoteId: "native-row",
					sortKey: 0,
					attributes: { region: "north" },
					occurrences: {
						name: [
							{ text: "Mbeya", properties: { lang: "en", zone: "valley" } },
						],
					},
				},
			],
		};
		const origin = originFor(content);
		const fields = [
			{ name: "code", properties: [] },
			{ name: "name", properties: [] },
			{ name: "name", properties: ["lang", "lang"] },
		];
		const binding = bindingFor("regional_villages", content.fields);
		await h.withTransaction(async (tx) =>
			createManagedLookupTablesInTransaction(
				tx,
				await authorized(tx),
				[
					{
						binding,
						name: "Regional villages",
						content,
						origin: {
							...origin,
							canonical: {
								...origin.canonical,
								fields,
								source: {
									inventory: "complete",
									distribution: "global",
									indexEvidence: "unobserved",
									fieldLayout: fields,
									rowAttributeLayout: ["region", "region"],
								},
							},
						},
					},
				],
				AT,
			),
		);
		const reviewed = await reviewedNow(binding.tableId);
		await h.withTransaction(async (tx) =>
			takeOverManagedLookupTableInTransaction(
				tx,
				await authorized(tx),
				binding.tableId,
				reviewed,
				LATER,
				{
					indexedFields: ["name"],
					indexedDeclarations: [1],
					sourceDigest: String(origin.canonical.digest),
				},
			),
		);
		const owned = await getLookupTable(SCOPE, binding.tableId);
		const column = columnId(owned, "name");
		const renamed = await updateLookupColumnWireName(SCOPE, {
			tableId: owned.id,
			expectedTableRevision: owned.tableRevision,
			columnId: column,
			wireName: "village_name",
		});
		await moveLookupColumn(SCOPE, {
			tableId: owned.id,
			expectedTableRevision: renamed.tableRevision,
			columnId: column,
			toIndex: 0,
		});
		const fixture = await getLookupFixtureData(SCOPE, [owned.id]);
		const wire = lookupWireNaming(fixture.definitions).tableFor(owned.id);
		const row = fixture.rowsByTable.get(owned.id)?.[0];
		if (!row) throw new Error("The reviewed table lost its row.");
		expect(lookupJsonDefinition(wire)).toEqual({
			tag: "regional_villages",
			fields: [
				{ name: "code", properties: [] },
				{ name: "village_name", properties: [] },
				{ name: "village_name", properties: ["lang", "lang"] },
			],
			itemAttributes: ["region", "region"],
		});
		expect(
			workerFixtureRow(wire, row).children.map(({ name, value }) => [
				name,
				value,
			]),
		).toEqual([
			["code", "001"],
			["village_name", "Mbeya"],
			["village_name", "Mbeya"],
		]);
		expect(lookupJsonRowContent(wire, row).fields.village_name).toEqual([
			{ value: "Mbeya", properties: { lang: "en", zone: "valley" } },
		]);
		const [definition] = fixture.definitions;
		const projected = workerFixtureRowBinder({
			...definition,
			workerAccess: "assigned",
		})({
			attributes: { region: "north" },
			fields: workerFixtureRow(wire, row).children.map(
				({ name, value, attributes }) => ({
					name,
					text: value,
					properties: attributes,
				}),
			),
		});
		expect(projected.occurrences?.[column]?.[0]).toMatchObject({
			text: "Mbeya",
			restoredAttributes: { zone: "valley" },
		});
		const [headers, values] = lookupWorkbookTypesRows([wire]);
		const firstIndex = headers.indexOf("field 2: is_indexed?");
		expect(firstIndex).toBeGreaterThan(0);
		expect(values[firstIndex]).toBe("yes");
		expect(headers).not.toContain("field 3: is_indexed?");

		const latest: ManagedLookupContent = {
			...content,
			fields: ["village_name", "code"],
			fieldDetails: {
				village_name: {
					repeated: true,
					index: "unobserved",
					properties: ["lang"],
				},
			},
			rowDetails: [
				{
					...content.rowDetails?.[0],
					remoteId: "native-row",
					occurrences: {
						village_name: [
							{ text: "Mbeya", properties: { lang: "en", zone: "valley" } },
						],
					},
				},
			],
		};
		const handBackReview = await reviewedNow(owned.id);
		await h.withTransaction(async (tx) =>
			refreshManagedLookupTableInTransaction(tx, await authorized(tx), {
				tableId: owned.id,
				content: latest,
				origin: originFor(latest),
				mode: "adopt",
				reviewed: handBackReview,
				at: new Date(LATER.getTime() + 1000),
				olderReadYields: true,
			}),
		);
		const current = await getLookupFixtureData(SCOPE, [owned.id]);
		expect(current.definitions[0].fixtureLayout).toBeUndefined();
		expect(
			lookupJsonDefinition(
				lookupWireNaming(current.definitions).tableFor(owned.id),
			).fields,
		).toEqual([
			{ name: "village_name", properties: ["lang"] },
			{ name: "code", properties: [] },
		]);
	});

	it("holds a takeover to the table it was reviewed at", async () => {
		const managed = await createManaged("takeover_review");
		const reviewed = await reviewedNow(managed.id);
		await refresh(managed.id, {
			fields: CONTENT.fields,
			rows: [{ name: "Gamma", code: "003" }],
		});
		const moved = await caught(
			h
				.db()
				.transaction()
				.execute(async (tx) =>
					takeOverManagedLookupTableInTransaction(
						tx,
						await authorized(tx),
						managed.id,
						reviewed,
						LATER,
					),
				),
		);
		expect(moved).toBeInstanceOf(LookupReviewMovedError);
		expect((await getLookupTable(SCOPE, managed.id)).hq?.managedBy).toBe(
			"commcare-hq",
		);
	});
});

describe("a row whose values keep details CommCare HQ restored", () => {
	const content: ManagedLookupContent = {
		fields: ["code", "name"],
		fieldDetails: {
			name: { repeated: true, index: "off", properties: ["lang"] },
		},
		rows: [{ code: "001" }],
		rowDetails: [
			{
				remoteId: "native-row",
				sortKey: 0,
				occurrences: {
					name: [
						{ text: "Mbeya", properties: { lang: "en", zone: "valley" } },
						{ text: "Iringa", properties: { lang: "sw", zone: "highland" } },
					],
				},
			},
		],
	};

	/** The taken-over table and its one row, as the row editor reads them. */
	async function ownedRow() {
		const managed = await createManaged("restored_villages", content);
		await takeOver(managed.id);
		const table = await getLookupTableWindow(SCOPE, managed.id);
		const [row] = table.rows;
		const name = columnId(table, "name");
		const list = row.occurrences?.[name];
		if (!list) throw new Error("The row lost its repeated values.");
		expect(list.map((item) => item.restoredAttributes)).toEqual([
			{ zone: "valley" },
			{ zone: "highland" },
		]);
		return { table, row, name, list };
	}

	async function storedOccurrences(tableId: LookupTableId, name: string) {
		const stored = await h
			.db()
			.selectFrom("lookup_rows")
			.select("content")
			.where("project_id", "=", SCOPE.projectId)
			.where("table_id", "=", tableId)
			.executeTakeFirstOrThrow();
		return (
			stored.content as {
				occurrences: Record<
					string,
					{ text: string; restoredAttributes?: unknown }[]
				>;
			}
		).occurrences[name];
	}

	it("keeps each value's details through the row editor's text change, move and removal", async () => {
		const { table, row, name, list } = await ownedRow();
		const [mbeya, iringa] = list;
		await updateLookupRow(SCOPE, {
			tableId: table.id,
			expectedTableRevision: table.tableRevision,
			rowId: row.id,
			values: row.values,
			content: {
				occurrences: {
					[name]: [{ ...iringa, text: "Iringa town" }, mbeya],
				},
			},
		});
		expect(await storedOccurrences(table.id, name)).toEqual([
			{
				text: "Iringa town",
				properties: iringa.properties,
				restoredAttributes: { zone: "highland" },
			},
			{
				text: "Mbeya",
				properties: mbeya.properties,
				restoredAttributes: { zone: "valley" },
			},
		]);
		const moved = await getLookupTable(SCOPE, table.id);
		await updateLookupRow(SCOPE, {
			tableId: table.id,
			expectedTableRevision: moved.tableRevision,
			rowId: row.id,
			values: row.values,
			content: { occurrences: { [name]: [mbeya] } },
		});
		expect(await storedOccurrences(table.id, name)).toEqual([
			{
				text: "Mbeya",
				properties: mbeya.properties,
				restoredAttributes: { zone: "valley" },
			},
		]);
	});

	it("refuses details the stored row does not hold", async () => {
		const { table, row, name, list } = await ownedRow();
		const forged = await caught(
			updateLookupRow(SCOPE, {
				tableId: table.id,
				expectedTableRevision: table.tableRevision,
				rowId: row.id,
				values: row.values,
				content: {
					occurrences: {
						[name]: [
							list[0],
							{ ...list[1], restoredAttributes: { zone: "valley" } },
						],
					},
				},
			}),
		);
		expect(forged).toMatchObject({
			code: "invalid_input",
			message: expect.stringContaining("no longer match this row"),
		});
		expect(await storedOccurrences(table.id, name)).toHaveLength(2);
	});

	it("refuses a whole-row change that cannot carry them, and keeps them through a value patch", async () => {
		const { table, row, name } = await ownedRow();
		const replace = inBatch({
			rowOperations: [
				{
					kind: "update",
					rowId: row.id,
					cells: [],
					content: {
						occurrences: {
							name: [
								{ text: "Mbeya", properties: { lang: "en" } },
								{ text: "Iringa", properties: { lang: "sw" } },
							],
						},
					},
				},
			],
		});
		expect(await caught(replace(table))).toMatchObject({
			code: "invalid_input",
			message: expect.stringContaining("one at a time"),
		});
		await inBatch({
			rowOperations: [
				{
					kind: "patch",
					rowId: row.id,
					changes: [
						{
							kind: "occurrence",
							columnId: name,
							index: 0,
							text: "Mbeya town",
						},
					],
				},
			],
		})(table);
		expect(await storedOccurrences(table.id, name)).toMatchObject([
			{ text: "Mbeya town", restoredAttributes: { zone: "valley" } },
			{ text: "Iringa", restoredAttributes: { zone: "highland" } },
		]);
	});
});
