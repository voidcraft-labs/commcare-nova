/**
 * One table's publish through CommCare HQ's JSON resources, over the real
 * destination ledger and journal in Postgres and a peer that answers as
 * `fixtures/resources/v0_1.py` and `v0_6.py` do: a table create refused at a
 * held tag and answered with no id, a row create appended at the table's
 * largest rank plus one whatever it is sent, a row update that writes the
 * rank it is sent, a delete of a missing row answered 404.
 *
 * The plausible failures: an unchanged table written again, a row matched by
 * its values, a request sent again whose first try landed, a row create
 * whose acknowledgement was lost adopted by its values, a ledger moved ahead
 * of its journal, two publishers of one table sending over each other's
 * plan, and a publish that ends with CommCare HQ's rows out of Nova's order.
 */

import { sql } from "kysely";
import { v7 } from "uuid";
import { describe, expect, it, vi } from "vitest";
import { withHttpPeer } from "@/__tests__/helpers/httpPeer";
import type { CommCareApiError } from "@/lib/commcare/hq/http";
import { lookupDeviceRow } from "@/lib/commcare/hq/lookupCoverage";
import type {
	HqLookupJsonDefinition,
	HqLookupJsonRow,
	HqLookupJsonWrite,
} from "@/lib/commcare/hq/lookupJson";
import { lookupDeviceWitness } from "@/lib/commcare/hq/lookupRestore";
import type { HqLookupTable } from "@/lib/commcare/hq/lookupTables";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import type { LookupRowId, LookupTableId } from "@/lib/domain/lookupIds";
import { createLookupTable } from "@/lib/lookup/service";
import {
	hqLookupJsonPort,
	type LookupJsonHq,
	type LookupJsonJournal,
	type LookupJsonRemoteRow,
	type LookupJsonStop,
	publishLookupTableJson,
} from "../lookupJsonExecutor";
import {
	approveLookupJsonRewriteWindow,
	beginLookupJsonWriteBatch,
	completeLookupJsonPublish,
	confirmLookupJsonComparison,
	discardLookupJsonComparison,
	dispatchLookupJsonOperation,
	journalLookupJsonOperation,
	type LookupJsonDestinationKey,
	markLookupJsonPublishVerified,
	readLookupJsonDestination,
	requestLookupJsonRewriteWindow,
	saveLookupJsonComparison,
	selectLookupJsonCreateInTransaction,
	settleLookupJsonOperationInTransaction,
} from "../lookupJsonLedger";
import {
	type HqLookupJsonContent,
	type LookupJsonLocalRow,
	lookupJsonDefinitionDigest,
	lookupJsonRowDigest,
} from "../lookupJsonPlan";

const h = setupAppStateTestDb("lookup_json_");

const PROJECT = "project-json";
const ACTOR = "json-publisher";
const HOLD_MS = 6 * 60_000;
const READER_DIGEST = "f".repeat(64);

const DEFINITION: HqLookupJsonDefinition = {
	tag: "types",
	fields: [{ name: "name", properties: ["lang"] }],
	itemAttributes: ["code"],
};

function content(name: string): HqLookupJsonContent {
	/* Surrounding spaces and an empty value with a property: what the
	 * workbook's reader would trim or drop, and the JSON resources keep. */
	return {
		fields: {
			name: [
				{ value: ` ${name} `, properties: { lang: "en" } },
				{ value: "", properties: { lang: "fr" } },
			],
		},
		itemAttributes: { code: name },
	};
}

/** A fixed Nova row id per name, so a renamed row is the same row. */
const ids = new Map<string, string>();
function rowId(name: string): string {
	let id = ids.get(name);
	if (id === undefined) {
		id = v7();
		ids.set(name, id);
	}
	return id;
}
function rows(...names: string[]) {
	return names.map((name) => ({
		novaRowId: rowId(name),
		content: content(name),
	}));
}
function renamed(row: string, to: string): LookupJsonLocalRow {
	return { novaRowId: rowId(row), content: content(to) };
}

type Fault = "lose-answer" | "lose-request" | "refuse";

/** CommCare HQ's lookup resources for one project space, as the source reads. */
class HqPeer implements LookupJsonHq {
	readonly tables = new Map<string, HqLookupTable>();
	readonly rows = new Map<
		string,
		{ tableId: string; sortKey: number; content: HqLookupJsonContent }
	>();
	readonly sent: string[] = [];
	/** The fault each next write meets, in order; absent is a plain answer. */
	readonly faults: (Fault | undefined)[] = [];
	private minted = 0;

	private mint(): string {
		this.minted++;
		return this.minted.toString(16).padStart(32, "0");
	}
	private refusal(status: number): CommCareApiError {
		return { success: false, status };
	}
	private async write<T>(
		label: string,
		apply: () => HqLookupJsonWrite<T>,
	): Promise<HqLookupJsonWrite<T>> {
		this.sent.push(label);
		const fault = this.faults.shift();
		if (fault === "refuse")
			return { kind: "not-applied", error: this.refusal(400) };
		if (fault === "lose-request")
			return {
				kind: "uncertain",
				error: { success: false, status: 503, cause: "timeout" },
			};
		const answer = apply();
		if (fault === "lose-answer" && answer.kind === "applied")
			return {
				kind: "uncertain",
				error: { success: false, status: 503, cause: "timeout" },
			};
		return answer;
	}

	async listTables() {
		return [...this.tables.values()];
	}
	private ordered(tableId: string): LookupJsonRemoteRow[] {
		return [...this.rows.entries()]
			.filter(([, row]) => row.tableId === tableId)
			.sort(
				([a, x], [b, y]) =>
					x.sortKey - y.sortKey || (a < b ? -1 : a > b ? 1 : 0),
			)
			.map(([id, row]) => ({
				id,
				sortKey: row.sortKey,
				digest: lookupJsonRowDigest(row.content),
			}));
	}
	async readRows(table: HqLookupTable) {
		return this.ordered(table.id);
	}
	/** How many next reads of one row CommCare HQ answers with an error. */
	failRowReads = 0;
	async readRow(table: HqLookupTable, id: string) {
		if (this.failRowReads > 0) {
			this.failRowReads--;
			return this.refusal(500);
		}
		return this.ordered(table.id).find((row) => row.id === id) ?? "missing";
	}
	createTable(definition: HqLookupJsonDefinition) {
		return this.write("POST table", () => {
			if ([...this.tables.values()].some((t) => t.tag === definition.tag))
				return { kind: "not-applied", error: this.refusal(400) };
			const id = this.mint();
			this.tables.set(id, {
				id,
				tag: definition.tag,
				isGlobal: true,
				fields: definition.fields.map((field) => field.name),
				fieldProperties: Object.fromEntries(
					definition.fields.map((field) => [field.name, field.properties]),
				),
				itemAttributes: definition.itemAttributes,
			});
			return { kind: "applied", value: true as const };
		});
	}
	indexes: readonly string[] = [];
	async readFixture(
		table: HqLookupTable,
		itemAttributes = table.itemAttributes ?? [],
	) {
		const witness = lookupDeviceWitness();
		for (const row of this.ordered(table.id)) {
			const content = this.rows.get(row.id)?.content;
			const projected =
				content && lookupDeviceRow({ ...table, itemAttributes }, content);
			if (!projected) return this.refusal(400);
			witness.observe(projected);
		}
		return { ...witness.finish(), indexedFields: this.indexes };
	}
	updateDefinition(id: string, definition: HqLookupJsonDefinition) {
		return this.write("PUT table", () => {
			const table = this.tables.get(id);
			if (!table || table.tag !== definition.tag)
				return { kind: "not-applied", error: this.refusal(400) };
			this.tables.set(id, {
				...table,
				fields: definition.fields.map(({ name }) => name),
				fieldProperties: Object.fromEntries(
					definition.fields.map(({ name, properties }) => [name, properties]),
				),
				itemAttributes: definition.itemAttributes,
			});
			return { kind: "applied", value: true as const };
		});
	}
	createRow(tableId: string, row: HqLookupJsonRow) {
		return this.write("POST row", () => {
			if (!this.tables.has(tableId))
				return { kind: "not-applied", error: this.refusal(400) };
			const ranks = this.ordered(tableId).map((held) => held.sortKey);
			const sortKey = ranks.length === 0 ? 0 : Math.max(...ranks) + 1;
			const id = this.mint();
			this.rows.set(id, { tableId, sortKey, content: contentOf(row) });
			return { kind: "applied", value: { id, sortKey } };
		});
	}
	afterRowUpdate: (() => void) | undefined;
	async updateRow(tableId: string, rowId: string, row: HqLookupJsonRow) {
		const result = await this.write(
			`PUT ${rowId.slice(-2)}@${row.sortKey}`,
			() => {
				if (!this.rows.has(rowId))
					return { kind: "not-applied", error: this.refusal(404) };
				this.rows.set(rowId, {
					tableId,
					sortKey: row.sortKey,
					content: contentOf(row),
				});
				return { kind: "applied", value: true as const };
			},
		);
		if (result.kind === "applied") this.afterRowUpdate?.();
		return result;
	}
	updateDistribution(id: string, tag: string, isGlobal: boolean) {
		return this.write(`DISTRIBUTION ${isGlobal ? "all" : "assigned"}`, () => {
			const table = this.tables.get(id);
			if (!table || table.tag !== tag)
				return { kind: "not-applied", error: this.refusal(404) };
			this.tables.set(id, { ...table, isGlobal });
			return { kind: "applied", value: true as const };
		});
	}

	updateRetainedAttributes(id: string, definition: HqLookupJsonDefinition) {
		return this.write(
			`ATTRIBUTES ${definition.itemAttributes.join(",")}`,
			() => {
				const table = this.tables.get(id);
				if (!table || table.tag !== definition.tag)
					return { kind: "not-applied", error: this.refusal(404) };
				for (const row of this.rows.values())
					if (
						row.tableId === id &&
						definition.itemAttributes.some(
							(key) => !Object.hasOwn(row.content.itemAttributes, key),
						)
					)
						throw new Error(
							"The worker fixture would fail because a declared row attribute is missing.",
						);
				this.tables.set(id, {
					...table,
					itemAttributes: definition.itemAttributes,
				});
				return { kind: "applied", value: true as const };
			},
		);
	}

	deleteRow(rowId: string) {
		return this.write(`DELETE ${rowId.slice(-2)}`, () => {
			if (!this.rows.delete(rowId))
				return { kind: "not-applied", error: this.refusal(404) };
			return { kind: "applied", value: true as const };
		});
	}
	/** Every row's id and name, in CommCare HQ's order. */
	view(): { id: string; name: string }[] {
		const table = [...this.tables.values()][0];
		if (table === undefined) return [];
		return this.ordered(table.id).map((row) => ({
			id: row.id,
			name: (
				this.rows.get(row.id)?.content.fields.name?.[0]?.value ?? ""
			).trim(),
		}));
	}
}

function contentOf(row: HqLookupJsonRow): HqLookupJsonContent {
	return { fields: row.fields, itemAttributes: row.itemAttributes };
}

async function seedTable(): Promise<LookupTableId> {
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	const table = await createLookupTable(
		{ projectId: PROJECT, actorId: ACTOR, role: "owner" },
		{
			name: "Types",
			tag: "types",
			columns: [{ wireName: "name", label: "Name", dataType: "text" }],
		},
	);
	return table.id;
}

/**
 * The journal over the real ledger. Admission here journals only: the
 * deployment's admission (`store.ts::admitLookupJsonWrite`) adds the
 * Project fence and the publisher's authority, which the JSON cases of
 * `publishSequence.postgres.test.ts` hold.
 */
function journalFor(
	key: LookupJsonDestinationKey,
	appId = "app-one",
	hooks: { beforeAdmit?: () => Promise<void> } = {},
): LookupJsonJournal {
	return {
		read: () => readLookupJsonDestination(h.db(), key),
		async admit(entry, expectedRevision, writeBatchBinding, rewriteBinding) {
			await hooks.beforeAdmit?.();
			const journaled = await h
				.db()
				.transaction()
				.execute((tx) =>
					journalLookupJsonOperation(tx, key, {
						expectedRevision,
						appId,
						actorUserId: ACTOR,
						entry,
						writeBatchBinding,
						rewriteBinding,
						...(rewriteBinding !== undefined && {
							readerDigest: READER_DIGEST,
						}),
					}),
				);
			return journaled.kind === "journaled"
				? {
						kind: "admitted",
						operationId: journaled.operationId,
						writeIds: [],
					}
				: journaled.kind === "window"
					? { kind: "refused", reason: "rewrite-window" }
					: journaled;
		},
		dispatch: (operationId) =>
			h
				.db()
				.transaction()
				.execute((tx) =>
					dispatchLookupJsonOperation(tx, key, operationId, HOLD_MS),
				),
		settle: (operationId, settlement) =>
			h
				.db()
				.transaction()
				.execute((tx) =>
					settleLookupJsonOperationInTransaction(
						tx,
						key,
						operationId,
						settlement,
					),
				),
	};
}

async function journalStates(): Promise<string[]> {
	const entries = await h
		.db()
		.selectFrom("lookup_json_operations")
		.select(["kind", "state"])
		.orderBy("admitted_at")
		.orderBy("id")
		.execute();
	return entries.map((entry) => `${entry.kind}:${entry.state}`);
}

async function setup() {
	const tableId = await seedTable();
	const key: LookupJsonDestinationKey = {
		projectId: PROJECT,
		server: "india",
		domain: "clinic",
		tableId,
	};
	return { key, hq: new HqPeer() };
}

function publish(
	hq: HqPeer,
	journal: LookupJsonJournal,
	local: readonly LookupJsonLocalRow[],
	now = Date.now,
) {
	return publishLookupTableJson({
		hq,
		journal,
		definition: DEFINITION,
		rows: local,
		holdMs: HOLD_MS,
		now,
	});
}

it("settles an unacknowledged native distribution change before updating retained rows", async () => {
	const { key, hq } = await setup();
	const journal = journalFor(key);
	expect(await publish(hq, journal, rows("a", "b"))).toMatchObject({
		kind: "published",
	});
	const original = await journal.read();
	const nativeIds = hq.view().map(({ id }) => id);
	await h
		.db()
		.updateTable("lookup_json_destinations")
		.set({
			retained_policy: JSON.stringify({
				global: true,
				indexedDeclarations: [0],
				indexedFieldSequence: ["name"],
				ownerDigest: "observed",
				assignmentEvidence: true,
			}),
		})
		.where("table_id", "=", key.tableId)
		.execute();
	hq.sent.length = 0;
	hq.faults.push("lose-answer");
	const verify = vi.fn(async (table: HqLookupTable) => {
		expect(table.isGlobal).toBe(false);
		return null;
	});
	const input = {
		hq,
		journal,
		definition: DEFINITION,
		rows: [rows("a")[0], renamed("b", "New clinic")],
		holdMs: HOLD_MS,
		retained: { global: true, desiredGlobal: false, verify },
	};
	expect(await publishLookupTableJson(input)).toEqual({
		kind: "published",
		remoteTableId: original.ledger?.remoteTableId,
		writes: 2,
	});
	expect(hq.sent).toEqual([
		"DISTRIBUTION assigned",
		`PUT ${nativeIds[1].slice(-2)}@1`,
	]);
	expect(hq.view().map(({ id }) => id)).toEqual(nativeIds);
	expect(verify).toHaveBeenCalledTimes(1);
	const settled = await journal.read();
	expect(settled.retainedPolicy).toMatchObject({
		global: false,
		indexedDeclarations: [0],
		ownerDigest: "observed",
	});
	expect(settled.open).toBeNull();
	expect(await journalStates()).toContain("update-distribution:applied");

	hq.sent.length = 0;
	const expanded = await publishLookupTableJson({
		...input,
		rows: [renamed("a", "Updated first"), input.rows[1]],
		retained: {
			global: false,
			desiredGlobal: true,
			verify: async (table) => {
				expect(table.isGlobal).toBe(true);
				return null;
			},
		},
	});
	expect(expanded).toEqual({
		kind: "published",
		remoteTableId: original.ledger?.remoteTableId,
		writes: 2,
	});
	expect(hq.sent).toEqual([
		`PUT ${nativeIds[0].slice(-2)}@0`,
		"DISTRIBUTION all",
	]);
	expect(hq.view().map(({ id }) => id)).toEqual(nativeIds);
});

it("settles a lost row create after this publish's own restriction against the restricted table", async () => {
	const { key, hq } = await setup();
	const journal = journalFor(key);
	expect(await publish(hq, journal, rows("a", "b"))).toMatchObject({
		kind: "published",
	});
	await h
		.db()
		.updateTable("lookup_json_destinations")
		.set({
			retained_policy: JSON.stringify({
				global: true,
				indexedDeclarations: [0],
				indexedFieldSequence: ["name"],
				ownerDigest: "observed",
				assignmentEvidence: true,
			}),
		})
		.where("table_id", "=", key.tableId)
		.execute();
	hq.sent.length = 0;
	hq.faults.push(undefined, "lose-answer");
	const result = await publishLookupTableJson({
		hq,
		journal,
		definition: DEFINITION,
		rows: rows("a", "b", "c"),
		holdMs: HOLD_MS,
		retained: {
			global: true,
			desiredGlobal: false,
			verify: async () => null,
		},
	});
	expect(hq.sent).toEqual(["DISTRIBUTION assigned", "POST row"]);
	/* Nothing changed in CommCare HQ but what Nova itself sent: the lost
	 * answer is a row Nova must name, never a table someone else changed. */
	expect(result).toMatchObject({
		kind: "stopped",
		stop: { kind: "unnamed-row" },
	});
});

it.each(["another publisher settled it", "its hold ended"] as const)(
	"sends nothing for an admitted request whose native ownership check outlasted it: %s",
	async (meanwhile) => {
		const { key, hq } = await setup();
		const journal = journalFor(key);
		expect(await publish(hq, journal, rows("a", "b"))).toMatchObject({
			kind: "published",
		});
		await h
			.db()
			.updateTable("lookup_json_destinations")
			.set({
				retained_policy: JSON.stringify({
					global: true,
					indexedDeclarations: [0],
					indexedFieldSequence: ["name"],
					ownerDigest: "observed",
					assignmentEvidence: true,
				}),
			})
			.where("table_id", "=", key.tableId)
			.execute();
		const native = [...hq.tables.values()][0];
		hq.sent.length = 0;
		/* The restore read after the admission takes longer than the
		 * request's hold, and meanwhile the open request is read as unable
		 * to land. */
		const verifyPriorOwnership = vi.fn(async () => {
			const open = (await journal.read()).open;
			if (open?.kind !== "update-distribution") return null;
			if (meanwhile === "another publisher settled it")
				await h
					.db()
					.transaction()
					.execute((tx) =>
						settleLookupJsonOperationInTransaction(tx, key, open.id, {
							kind: "not-applied",
						}),
					);
			else
				await h
					.db()
					.updateTable("lookup_json_operations")
					.set({ admitted_at: sql`now() - interval '10 minutes'` })
					.where("id", "=", open.id)
					.execute();
			return null;
		});
		const result = await publishLookupTableJson({
			hq,
			journal,
			definition: DEFINITION,
			rows: rows("a", "b"),
			holdMs: HOLD_MS,
			retained: {
				global: true,
				desiredGlobal: false,
				verifyPriorOwnership,
				verify: async () => null,
			},
		});
		expect(verifyPriorOwnership).toHaveBeenCalled();
		expect(hq.sent).toEqual([]);
		expect(hq.tables.get(native.id)?.isGlobal).toBe(true);
		expect(result).toMatchObject({
			kind: "stopped",
			stop: {
				kind: meanwhile === "its hold ended" ? "checkpoint" : "busy",
			},
			writes: 0,
		});
		expect(await journalStates()).toContain("update-distribution:not-applied");
		expect((await journal.read()).open).toBeNull();
	},
);

it("keeps a request on its way through an ownership read longer than its hold", async () => {
	const { key, hq } = await setup();
	const journal = journalFor(key);
	expect(await publish(hq, journal, rows("a", "b"))).toMatchObject({
		kind: "published",
	});
	await h
		.db()
		.updateTable("lookup_json_destinations")
		.set({
			retained_policy: JSON.stringify({
				global: true,
				indexedDeclarations: [0],
				indexedFieldSequence: ["name"],
				ownerDigest: "observed",
				assignmentEvidence: true,
			}),
		})
		.where("table_id", "=", key.tableId)
		.execute();
	const native = [...hq.tables.values()][0];
	hq.sent.length = 0;
	/* A hold short enough that the read below outlasts it twice over. */
	const holdMs = 1_200;
	const held: LookupJsonJournal = {
		...journal,
		dispatch: (operationId) =>
			h
				.db()
				.transaction()
				.execute((tx) =>
					dispatchLookupJsonOperation(tx, key, operationId, holdMs),
				),
	};
	const admittedAt = async (id: string) =>
		(
			await h
				.db()
				.selectFrom("lookup_json_operations")
				.select("admitted_at")
				.where("id", "=", id)
				.executeTakeFirstOrThrow()
		).admitted_at;
	const renewed: boolean[] = [];
	const verifyPriorOwnership = vi.fn(async () => {
		const open = (await journal.read()).open;
		if (open?.kind !== "update-distribution") return null;
		const before = await admittedAt(open.id);
		await new Promise((resolve) => setTimeout(resolve, holdMs * 2.5));
		renewed.push((await admittedAt(open.id)).getTime() > before.getTime());
		return null;
	});
	const result = await publishLookupTableJson({
		hq,
		journal: held,
		definition: DEFINITION,
		rows: rows("a", "b"),
		holdMs,
		retained: {
			global: true,
			desiredGlobal: false,
			verifyPriorOwnership,
			verify: async () => null,
		},
	});
	expect(renewed).toEqual([true]);
	expect(hq.sent).toEqual(["DISTRIBUTION assigned"]);
	expect(hq.tables.get(native.id)?.isGlobal).toBe(false);
	expect(result).toMatchObject({ kind: "published" });
	expect(await journalStates()).toContain("update-distribution:applied");
});

it("leaves a request its publisher sends while another publish judges it unable to land", async () => {
	const { key } = await setup();
	const journal = journalFor(key);
	const created = await journal.admit(
		{
			kind: "create-table",
			tag: DEFINITION.tag,
			definitionDigest: lookupJsonDefinitionDigest(DEFINITION),
		},
		null,
	);
	if (created.kind !== "admitted") throw new Error("Expected the admission.");
	const { operationId } = created;
	/* The second publish reads the request when its hold has passed by its
	 * own clock; while it reads CommCare HQ, the first publisher's request
	 * leaves, which starts its hold again. */
	class SendingMeanwhile extends HqPeer {
		override async listTables() {
			if (this.sent.length === 0 && !this.dispatched) {
				this.dispatched = true;
				expect(await journal.dispatch(operationId, [])).toBe("sending");
			}
			return super.listTables();
		}
		dispatched = false;
	}
	const hq = new SendingMeanwhile();
	const result = await publish(
		hq,
		journal,
		rows("a"),
		() => Date.now() + HOLD_MS + 60_000,
	);
	expect(result).toMatchObject({
		kind: "stopped",
		stop: { kind: "unknown-outcome" },
		writes: 0,
	});
	expect(hq.sent).toEqual([]);
	expect((await journal.read()).open).toMatchObject({
		id: operationId,
		state: "admitted",
	});
});

it.each([true, false])(
	"keeps native distribution until assignments are verified and compacts only incompatible ranks (global: %s)",
	async (wasGlobal) => {
		const { key, hq } = await setup();
		const journal = journalFor(key);
		const local = rows("a", "b");
		const baseline = await publish(hq, journal, local);
		if (baseline.kind !== "published")
			throw new Error("Expected the original lookup table.");
		const native = hq.tables.get(baseline.remoteTableId);
		if (!native) throw new Error("Expected the native lookup table.");
		hq.tables.set(native.id, { ...native, isGlobal: wasGlobal });
		const ids = hq.view().map(({ id }) => id);
		for (const id of ids) {
			const row = hq.rows.get(id);
			if (!row) throw new Error("Expected the original row.");
			hq.rows.set(id, { ...row, sortKey: 500_000_000 });
		}
		await h
			.db()
			.updateTable("lookup_json_destination_rows")
			.set({ sort_key: 500_000_000 })
			.where("table_id", "=", key.tableId)
			.execute();
		const policy = {
			global: wasGlobal,
			indexedDeclarations: [],
			indexedFieldSequence: [],
			ownerDigest: "previous",
			assignmentEvidence: true,
		};
		const remember = (ownerDigest: string) =>
			h
				.db()
				.updateTable("lookup_json_destinations")
				.set({ retained_policy: JSON.stringify({ ...policy, ownerDigest }) })
				.where("table_id", "=", key.tableId)
				.execute();
		await remember("previous");
		hq.sent.length = 0;
		const updateAssignments = vi.fn(async (table: HqLookupTable) => {
			expect(table.isGlobal).toBe(wasGlobal);
			expect(
				(await hq.readRows(table)).map(({ id, sortKey }) => [id, sortKey]),
			).toEqual(ids.map((id, position) => [id, position]));
			return { writes: 1, stop: { kind: "assignment-receipt" } as const };
		});
		const input = {
			hq,
			journal,
			definition: DEFINITION,
			rows: local,
			holdMs: HOLD_MS,
			retained: {
				global: wasGlobal,
				desiredGlobal: !wasGlobal,
				assignmentRows: new Set(local.map(({ novaRowId }) => novaRowId)),
				assignmentDigest: "reviewed",
				updateAssignments,
				verifyPriorOwnership: async () => null,
				verify: async (table: HqLookupTable) => {
					expect(table.isGlobal).toBe(!wasGlobal);
					return null;
				},
			},
		};
		expect(await publishLookupTableJson(input)).toMatchObject({
			kind: "stopped",
			stop: { kind: "assignment-receipt" },
		});
		expect(hq.sent).toEqual(
			ids.map((id, position) => `PUT ${id.slice(-2)}@${position}`),
		);
		expect(hq.tables.get(native.id)?.isGlobal).toBe(wasGlobal);
		// The assignment writer or published-workbook review records its
		// verified result before the executor can change distribution.
		await remember("reviewed");
		expect(await publishLookupTableJson(input)).toMatchObject({
			kind: "published",
			writes: 1,
		});
		expect(updateAssignments).toHaveBeenCalledOnce();
		expect(hq.sent.at(-1)).toBe(
			`DISTRIBUTION ${wasGlobal ? "assigned" : "all"}`,
		);
		expect(hq.view().map(({ id }) => id)).toEqual(ids);
	},
);

it.each([false, true])(
	"updates row attributes in the original table, with a distribution restriction: %s",
	async (originallyGlobal) => {
		const { key, hq } = await setup();
		const journal = journalFor(key);
		const baseline = await publish(hq, journal, rows("a", "b"));
		if (baseline.kind !== "published")
			throw new Error("Expected the baseline publish to land.");
		const nativeTable = hq.tables.get(baseline.remoteTableId);
		if (!nativeTable) throw new Error("Expected the retained native table.");
		hq.tables.set(nativeTable.id, {
			...nativeTable,
			isGlobal: originallyGlobal,
		});
		await h
			.db()
			.updateTable("lookup_json_destinations")
			.set({
				retained_policy: JSON.stringify({
					global: originallyGlobal,
					indexedDeclarations: [0],
					indexedFieldSequence: ["name"],
					ownerDigest: "observed",
					assignmentEvidence: true,
				}),
			})
			.where("table_id", "=", key.tableId)
			.execute();
		const nativeIds = hq.view().map(({ id }) => id);
		hq.sent.length = 0;
		hq.faults.push("lose-answer");
		const desired = { ...DEFINITION, itemAttributes: ["region"] };
		const transferGuard = vi.fn(
			async (_table: HqLookupTable): Promise<LookupJsonStop | null> => {
				if ((await journal.read()).open?.kind !== "update-distribution")
					throw new Error("Expected the retained write to have been admitted.");
				return { kind: "not-verified" };
			},
		);
		const publishUpdate = () =>
			publishLookupTableJson({
				hq,
				journal,
				holdMs: HOLD_MS,
				definition: desired,
				rows: rows("a", "b").map((row, index) => ({
					...row,
					content: {
						...row.content,
						itemAttributes: { region: index === 0 ? "North" : "South" },
					},
				})),
				retained: {
					global: originallyGlobal,
					desiredGlobal: false,
					verifyPriorOwnership: transferGuard,
					verify: async (table) => {
						expect(table.isGlobal).toBe(false);
						expect(table.fields).toEqual(nativeTable.fields);
						expect(table.fieldProperties).toEqual(nativeTable.fieldProperties);
						expect(table.itemAttributes).toEqual(desired.itemAttributes);
						return null;
					},
				},
			});
		if (originallyGlobal) {
			expect(await publishUpdate()).toMatchObject({
				kind: "stopped",
				stop: { kind: "not-verified" },
				writes: 0,
			});
			expect(hq.sent).toEqual([]);
			expect((await journal.read()).open).toBeNull();
			transferGuard.mockResolvedValue(null);
		}
		const plan = await publishUpdate();
		expect(plan).toEqual({
			kind: "published",
			remoteTableId: nativeTable.id,
			writes: originallyGlobal ? 5 : 4,
		});
		expect(hq.sent).toEqual([
			...(originallyGlobal ? ["DISTRIBUTION assigned"] : []),
			"ATTRIBUTES ",
			`PUT ${nativeIds[0].slice(-2)}@0`,
			`PUT ${nativeIds[1].slice(-2)}@1`,
			"ATTRIBUTES region",
		]);
		expect(hq.view().map(({ id }) => id)).toEqual(nativeIds);
		expect(
			(await journalStates()).filter((state) =>
				state.startsWith("update-retained-attributes"),
			),
		).toEqual([
			"update-retained-attributes:applied",
			"update-retained-attributes:applied",
		]);
	},
);

describe("a table published through CommCare HQ's JSON resources", () => {
	it("coordinates live row edits and resumes only under a renewed window", async () => {
		const { key, hq } = await setup();
		const journal = journalFor(key);
		const binding = "d".repeat(64);
		const connectionDigest = "e".repeat(64);
		const revisions = { definitionRevision: "1", rowsRevision: "2" };
		const tx = h.db().transaction();
		const original = await publish(hq, journal, rows("a", "b", "c"));
		expect(original.kind).toBe("published");
		const finish = (revision: string) =>
			tx.execute((trx) =>
				markLookupJsonPublishVerified(trx, key, revision, binding, binding),
			);
		const originalRevision = (await journal.read()).revision;
		expect(originalRevision).not.toBeNull();
		await expect(finish(originalRevision as string)).resolves.toBe(true);
		const ids = hq.view().map(({ id }) => id);
		const intended = [
			{ novaRowId: rowId("a"), content: content("A") },
			{ novaRowId: rowId("b"), content: content("B") },
			{ novaRowId: rowId("c"), content: content("C") },
		];
		const run = (requests?: number) =>
			publishLookupTableJson({
				hq,
				journal,
				definition: DEFINITION,
				rows: intended,
				holdMs: HOLD_MS,
				rewriteWindow: {
					binding,
					request: (revision, remoteTableId) =>
						tx.execute((trx) =>
							requestLookupJsonRewriteWindow(trx, key, {
								actorId: ACTOR,
								connectionDigest,
								...revisions,
								readerDigest: READER_DIGEST,
								readerNames: ["Clinic visits"],
								binding,
								revision,
								remoteTableId,
							}),
						),
				},
				writeBatch: {
					binding,
					begin: (revision) =>
						tx.execute((trx) =>
							beginLookupJsonWriteBatch(trx, key, revision, binding),
						),
					end: finish,
					finish,
				},
				...(requests !== undefined && {
					writeBudget: { requests, until: Infinity },
				}),
			});
		const approve = async (
			actorId: string,
			connection = connectionDigest,
			readerDigest = READER_DIGEST,
		) => {
			const window = (await journal.read()).rewriteWindow;
			if (!window) throw new Error("Expected the requested window");
			return tx.execute((trx) =>
				approveLookupJsonRewriteWindow(
					trx,
					key,
					actorId,
					connection,
					window.requestedAt,
					revisions,
					readerDigest,
				),
			);
		};
		hq.sent.length = 0;
		await expect(run()).resolves.toMatchObject({
			kind: "stopped",
			stop: { kind: "rewrite-window" },
			writes: 0,
		});
		await expect(approve("other-publisher")).resolves.toBeNull();
		await expect(approve(ACTOR, "reconnected")).resolves.toBeNull();
		await expect(
			approve(ACTOR, connectionDigest, "new-reader"),
		).resolves.toBeNull();
		expect(hq.sent).toEqual([]);
		await expect(approve(ACTOR)).resolves.toEqual(expect.any(String));
		await expect(
			publish(hq, journalFor(key, "another-app"), [
				{ novaRowId: rowId("a"), content: content("different") },
				...rows("b", "c"),
			]),
		).resolves.toMatchObject({ kind: "stopped", writes: 0 });
		await expect(run(1)).resolves.toMatchObject({
			kind: "stopped",
			stop: { kind: "checkpoint" },
			writes: 1,
		});
		const expired = (await journal.read()).rewriteWindow;
		await h
			.db()
			.updateTable("lookup_json_destinations")
			.set({
				rewrite_window: JSON.stringify({
					...expired,
					expiresAt: new Date(0).toISOString(),
				}),
			})
			.where("project_id", "=", key.projectId)
			.where("table_id", "=", key.tableId)
			.execute();
		await expect(run()).resolves.toMatchObject({
			kind: "stopped",
			stop: { kind: "rewrite-window" },
			writes: 0,
		});
		await expect(approve(ACTOR)).resolves.toEqual(expect.any(String));
		await expect(run()).resolves.toMatchObject({
			kind: "published",
			writes: 2,
		});
		expect(hq.view().map(({ id }) => id)).toEqual(ids);
		expect(hq.view().map(({ name }) => name)).toEqual(["A", "B", "C"]);
		expect((await journal.read()).rewriteWindow).toBeUndefined();
		await expect(run()).resolves.toMatchObject({
			kind: "published",
			writes: 0,
		});
	});

	it("lets the person who started a window publish a changed plan, and tells anyone else whose window it is", async () => {
		const { key, hq } = await setup();
		const journal = journalFor(key);
		const connectionDigest = "e".repeat(64);
		const revisions = { definitionRevision: "1", rowsRevision: "2" };
		const tx = h.db().transaction();
		const first = "1".repeat(64);
		expect((await publish(hq, journal, rows("a", "b", "c"))).kind).toBe(
			"published",
		);
		const baseline = (await journal.read()).revision as string;
		/* A verified publish: from here workers may be reading the table. */
		await expect(
			tx.execute((trx) =>
				markLookupJsonPublishVerified(trx, key, baseline, first, first),
			),
		).resolves.toBe(true);
		const run = (
			actorId: string,
			binding: string,
			intended: readonly LookupJsonLocalRow[],
			readerDigest = READER_DIGEST,
			tableRevisions = revisions,
		) => {
			const finish = (revision: string) =>
				tx.execute((trx) =>
					markLookupJsonPublishVerified(
						trx,
						key,
						revision,
						binding,
						binding,
						actorId,
					),
				);
			return publishLookupTableJson({
				hq,
				journal,
				definition: DEFINITION,
				rows: intended,
				holdMs: HOLD_MS,
				rewriteWindow: {
					binding,
					request: (revision, remoteTableId) =>
						tx.execute((trx) =>
							requestLookupJsonRewriteWindow(trx, key, {
								actorId,
								connectionDigest,
								...tableRevisions,
								readerDigest,
								readerNames: ["Clinic visits"],
								binding,
								revision,
								remoteTableId,
							}),
						),
				},
				writeBatch: {
					binding,
					begin: (revision) =>
						tx.execute((trx) =>
							beginLookupJsonWriteBatch(trx, key, revision, binding),
						),
					end: finish,
					finish,
				},
			});
		};
		const approve = async (
			tableRevisions = revisions,
			readerDigest = READER_DIGEST,
		) => {
			const window = (await journal.read()).rewriteWindow;
			if (!window) throw new Error("Expected the requested window");
			return tx.execute((trx) =>
				approveLookupJsonRewriteWindow(
					trx,
					key,
					ACTOR,
					connectionDigest,
					window.requestedAt,
					tableRevisions,
					readerDigest,
				),
			);
		};
		const planned = [renamed("a", "A"), renamed("b", "B"), ...rows("c")];
		hq.sent.length = 0;
		await expect(run(ACTOR, first, planned)).resolves.toMatchObject({
			kind: "stopped",
			stop: { kind: "rewrite-window" },
			writes: 0,
		});
		await expect(approve()).resolves.toEqual(expect.any(String));

		/* Another person's publish meets the running window: it is told the
		 * window is someone else's, never that a publish is writing. */
		const elsewhere = "2".repeat(64);
		await expect(
			run("other-publisher", elsewhere, planned),
		).resolves.toMatchObject({
			kind: "stopped",
			stop: { kind: "rewrite-window-held" },
			writes: 0,
		});
		await expect(
			run("other-publisher", elsewhere, rows("a", "b", "c")),
		).resolves.toMatchObject({
			kind: "stopped",
			stop: { kind: "rewrite-window-held" },
			writes: 0,
		});
		/* Nor does an edit to one of the apps reading the table make the
		 * window anyone else's to replace. */
		await expect(
			run("other-publisher", elsewhere, planned, "f".repeat(64)),
		).resolves.toMatchObject({
			kind: "stopped",
			stop: { kind: "rewrite-window-held" },
			writes: 0,
		});
		expect((await journal.read()).rewriteWindow).toMatchObject({
			actorId: ACTOR,
			binding: first,
			expiresAt: expect.any(String),
		});

		/* The person corrects a row inside their own window. The window
		 * approved only the earlier plan, so it ends and they start one for
		 * this plan. */
		const corrected = [renamed("a", "A2"), renamed("b", "B"), ...rows("c")];
		const second = "3".repeat(64);
		const correctedRevisions = { ...revisions, rowsRevision: "3" };
		await expect(
			run(ACTOR, second, corrected, READER_DIGEST, correctedRevisions),
		).resolves.toMatchObject({
			kind: "stopped",
			stop: { kind: "rewrite-window", replaced: "changed" },
			writes: 0,
		});
		const replaced = (await journal.read()).rewriteWindow;
		expect(replaced).toMatchObject({ actorId: ACTOR, binding: second });
		expect(replaced?.expiresAt).toBeUndefined();
		expect(hq.sent).toEqual([]);
		await expect(approve(correctedRevisions)).resolves.toEqual(
			expect.any(String),
		);
		await expect(
			run(ACTOR, second, corrected, READER_DIGEST, correctedRevisions),
		).resolves.toMatchObject({
			kind: "published",
			writes: 2,
		});
		expect(hq.view().map(({ name }) => name)).toEqual(["A2", "B", "c"]);
		expect((await journal.read()).rewriteWindow).toBeUndefined();

		/* The same update, unchanged, published from somewhere other than
		 * where the window was started (another app of the Project, say):
		 * the person is told that, never that their update changed. */
		hq.sent.length = 0;
		const update = [renamed("a", "A4"), renamed("b", "B4"), ...rows("c")];
		const updateRevisions = { ...revisions, rowsRevision: "4" };
		await expect(
			run(ACTOR, "6".repeat(64), update, READER_DIGEST, updateRevisions),
		).resolves.toMatchObject({ stop: { kind: "rewrite-window" } });
		expect((await journal.read()).rewriteWindow?.binding).toBe("6".repeat(64));
		await expect(approve(updateRevisions)).resolves.toEqual(expect.any(String));
		await expect(
			run(ACTOR, "7".repeat(64), update, READER_DIGEST, updateRevisions),
		).resolves.toMatchObject({
			kind: "stopped",
			stop: { kind: "rewrite-window", replaced: "another-publish" },
			writes: 0,
		});
		await expect(approve(updateRevisions)).resolves.toEqual(expect.any(String));
		/* An app that starts reading the table while the window runs: the
		 * window was started for the apps that read it then. */
		await expect(
			run(ACTOR, "8".repeat(64), update, "a".repeat(64), updateRevisions),
		).resolves.toMatchObject({
			kind: "stopped",
			stop: { kind: "rewrite-window", replaced: "readers" },
			writes: 0,
		});
		expect((await journal.read()).rewriteWindow).toMatchObject({
			binding: "8".repeat(64),
			readerDigest: "a".repeat(64),
		});
		expect(hq.sent).toEqual([]);

		/* A window whose update the person undoes before publishing: the
		 * publish finds nothing to write, and ends their window. */
		const third = "4".repeat(64);
		await expect(
			run(ACTOR, third, [renamed("a", "A3"), renamed("b", "B3"), ...rows("c")]),
		).resolves.toMatchObject({
			kind: "stopped",
			stop: { kind: "rewrite-window" },
		});
		await expect(approve()).resolves.toEqual(expect.any(String));
		hq.sent.length = 0;
		await expect(run(ACTOR, "5".repeat(64), corrected)).resolves.toMatchObject({
			kind: "published",
			writes: 0,
		});
		expect(hq.sent).toEqual([]);
		expect((await journal.read()).rewriteWindow).toBeUndefined();
	});

	it("does not dispatch a mutation when the native permission read finishes after expiry", async () => {
		const writeBefore = Date.now() + 30_000;
		const clock = vi.spyOn(Date, "now");
		try {
			await withHttpPeer(async (peer) => {
				peer
					.get("https://india.commcarehq.org")
					.intercept({
						method: "GET",
						path: /^\/a\/clinic\/api\/device-log\/v1\/\?/,
					})
					.reply(() => {
						clock.mockReturnValue(writeBefore);
						return { statusCode: 200, data: { objects: [] } };
					});
				const hq = hqLookupJsonPort(
					{
						server: "india",
						username: "editor@example.org",
						apiKey: "synthetic",
					},
					"clinic",
					1,
				);
				await expect(hq.createTable(DEFINITION, writeBefore)).resolves.toEqual({
					kind: "rewrite-window-ended",
				});
			});
		} finally {
			clock.mockRestore();
		}
	});

	it("creates a table tagged types with its exact values, and a second publish from another app writes nothing", async () => {
		const { key, hq } = await setup();
		const first = await publish(hq, journalFor(key), rows("a", "b", "c"));
		expect(first).toMatchObject({ kind: "published", writes: 5 });
		expect(hq.sent).toEqual([
			"POST table",
			"PUT table",
			"POST row",
			"POST row",
			"POST row",
		]);
		expect(hq.view().map((row) => row.name)).toEqual(["a", "b", "c"]);
		/* The values CommCare HQ holds are Nova's, spaces and empty value kept. */
		const [held] = [...hq.rows.values()];
		expect(held?.content).toEqual(content("a"));

		const destination = await readLookupJsonDestination(h.db(), key);
		expect(destination.ledger?.rows.map((row) => row.remoteId)).toEqual(
			hq.view().map((row) => row.id),
		);
		expect(destination.open).toBeNull();

		hq.sent.length = 0;
		const second = await publish(
			hq,
			journalFor(key, "app-two"),
			rows("a", "b", "c"),
		);
		expect(second).toMatchObject({ kind: "published", writes: 0 });
		expect(hq.sent).toEqual([]);
		expect(await journalStates()).toEqual([
			"create-table:applied",
			"update-table:applied",
			"create-row:applied",
			"create-row:applied",
			"create-row:applied",
		]);
	});

	it.each([false, true])(
		"retires required attributes before rewriting rows and activates the new fixture (new attribute: %s)",
		async (replaceAttribute) => {
			const { key, hq } = await setup();
			const journal = journalFor(key);
			const original = await publish(hq, journal, rows("a", "b"));
			if (original.kind !== "published")
				throw new Error("Expected the original table");
			const identities = hq.view().map(({ id }) => id);
			const desired = {
				...DEFINITION,
				itemAttributes: replaceAttribute ? ["district"] : [],
			};
			const itemAttributes: Readonly<Record<string, string>> = replaceAttribute
				? { district: "coast" }
				: {};
			const amended: LookupJsonLocalRow[] = rows("a", "b").map((row) => ({
				...row,
				content: {
					...row.content,
					itemAttributes,
				},
			}));
			hq.afterRowUpdate = () => {
				expect(hq.tables.get(original.remoteTableId)?.itemAttributes).toEqual(
					[],
				);
			};
			hq.sent.length = 0;
			const result = await publishLookupTableJson({
				hq,
				journal,
				definition: desired,
				rows: amended,
				holdMs: HOLD_MS,
			});
			expect(result).toMatchObject({
				kind: "published",
				remoteTableId: original.remoteTableId,
			});
			expect(hq.sent.map((request) => request.split("@")[0])).toEqual([
				"PUT table",
				...identities.map((id) => `PUT ${id.slice(-2)}`),
				"PUT table",
				...(replaceAttribute ? ["PUT table"] : []),
			]);
			expect(hq.view().map(({ id }) => id)).toEqual(identities);
			expect(hq.tables.get(original.remoteTableId)?.itemAttributes).toEqual(
				desired.itemAttributes,
			);
			expect(
				[...hq.rows.values()].map(({ content }) => content.itemAttributes),
			).toEqual([
				replaceAttribute ? { district: "coast" } : {},
				replaceAttribute ? { district: "coast" } : {},
			]);
			expect((await journal.read()).pendingFixtureActivation).toBeUndefined();
		},
	);

	it("backfills rows before extending a lookup table definition under the held ID", async () => {
		const { key, hq } = await setup();
		const original = await publish(hq, journalFor(key), rows("west", "east"));
		if (original.kind !== "published")
			throw new Error("Expected the original table");
		const id = original.remoteTableId;
		const identities = hq.view().map((row) => row.id);
		const desired: HqLookupJsonDefinition = {
			...DEFINITION,
			fields: [...DEFINITION.fields, { name: "village", properties: [] }],
			itemAttributes: [...DEFINITION.itemAttributes, "district"],
		};
		const amended = rows("west", "east").map((row, index) => ({
			...row,
			content: {
				fields: {
					...row.content.fields,
					village: index === 0 ? [{ value: "Vale", properties: {} }] : [],
				},
				itemAttributes: { ...row.content.itemAttributes, district: "coast" },
			},
		}));
		const apply = () =>
			publishLookupTableJson({
				hq,
				journal: journalFor(key),
				definition: desired,
				rows: amended,
				holdMs: HOLD_MS,
			});
		hq.sent.length = 0;
		hq.indexes = ["name"];
		await expect(apply()).resolves.toMatchObject({
			kind: "stopped",
			stop: { kind: "review", reason: "schema-change" },
			writes: 0,
		});
		expect(hq.sent).toEqual([]);
		hq.indexes = [];
		let backfilled = 0;
		const stranger = "f".repeat(32);
		hq.afterRowUpdate = () => {
			if (++backfilled === 2)
				hq.rows.set(stranger, {
					tableId: id,
					sortKey: 3,
					content: content("coast"),
				});
		};
		await expect(apply()).resolves.toMatchObject({
			kind: "stopped",
			writes: 2,
			stop: { kind: "review", reason: "rows-changed" },
		});
		expect(hq.tables.get(id)).toMatchObject({ itemAttributes: ["code"] });
		expect(hq.sent.map((request) => request.split("@")[0])).toEqual(
			identities.map((rowId) => `PUT ${rowId.slice(-2)}`),
		);
		hq.afterRowUpdate = undefined;
		hq.rows.delete(stranger);
		await expect(apply()).resolves.toMatchObject({
			kind: "published",
			remoteTableId: id,
			writes: 2,
		});
		expect(hq.sent.slice(-2)).toEqual(["PUT table", "PUT table"]);
		expect(hq.view().map((row) => row.id)).toEqual(identities);
		expect(hq.tables.get(id)).toMatchObject({
			fields: ["name", "village"],
			itemAttributes: ["code", "district"],
		});
		expect(hq.rows.get(identities[1])?.content.fields.village).toEqual([]);
		expect(await journalStates()).toContain("update-table:applied");
		await expect(apply()).resolves.toMatchObject({
			kind: "published",
			writes: 0,
		});
	});

	it("resumes an ordered remote comparison after a restart and spots HQ edits in a previously checked section", async () => {
		const { key } = await setup();
		const journal = journalFor(key);
		const created = await journal.admit(
			{
				kind: "create-table",
				tag: DEFINITION.tag,
				definitionDigest: lookupJsonDefinitionDigest(DEFINITION),
			},
			null,
		);
		if (created.kind !== "admitted")
			throw new Error("Table receipt not admitted");
		const table: HqLookupTable = {
			id: "a".repeat(32),
			tag: DEFINITION.tag,
			isGlobal: true,
			fields: ["name"],
			fieldProperties: { name: ["lang"] },
			itemAttributes: ["code"],
		};
		await journal.settle(
			created.operationId,
			{ kind: "applied", remoteId: table.id },
			{ writeIds: [], answered: true },
		);
		const local = rows(
			...Array.from({ length: 10001 }, (_, index) => `village-${index}`),
		);
		const remote = local.map((row, index) => ({
			id: (index + 1).toString(16).padStart(32, "0"),
			sortKey: index,
			digest: lookupJsonRowDigest(row.content),
		}));
		const storedRows = local.map((row, index) => ({
			project_id: key.projectId,
			server: key.server,
			domain: key.domain,
			table_id: key.tableId,
			row_id: row.novaRowId as LookupRowId,
			remote_row_id: remote[index].id,
			sort_key: remote[index].sortKey,
			digest: remote[index].digest,
		}));
		for (let base = 0; base < storedRows.length; base += 1000)
			await h
				.db()
				.insertInto("lookup_json_destination_rows")
				.values(storedRows.slice(base, base + 1000))
				.execute();

		let tick = 0;
		let countReads = 0;
		let addRowAfterSecondPass = false;
		const details: string[] = [];
		const writes: string[] = [];
		const positions = new Map(remote.map(({ id }, index) => [id, index]));
		const never = async (): Promise<never> => {
			throw new Error("An unverified inventory must send nothing");
		};
		const boundedPeer: LookupJsonHq = {
			listTables: async () => [table],
			readRows: never,
			readRow: async (_, id) => {
				details.push(id);
				tick++;
				const index = positions.get(id);
				return index === undefined || remote[index].id !== id
					? "missing"
					: remote[index];
			},
			createTable: never,
			createRow: never,
			updateRow: async (_, id, row) => {
				const index = positions.get(id);
				if (index === undefined) throw new Error("Unexpected row ID");
				writes.push(id);
				remote[index] = {
					id,
					sortKey: row.sortKey,
					digest: lookupJsonRowDigest(row),
				};
				return { kind: "applied", value: true };
			},
			deleteRow: never,
			inventory: {
				verifyDefinition: async () => null,
				async count() {
					countReads++;
					const extra =
						addRowAfterSecondPass && details.length === remote.length * 2;
					return { count: remote.length + Number(extra) };
				},
			},
		};
		const nextRequest = (readable = 3000) =>
			publishLookupTableJson({
				hq: boundedPeer,
				journal: journalFor(key),
				definition: DEFINITION,
				rows: local,
				holdMs: HOLD_MS,
				now: () => tick,
				comparison: {
					binding: "same-authorized-plan",
					until: tick + readable,
					save: (progress) => saveLookupJsonComparison(h.db(), key, progress),
					confirm: (progress, openId) =>
						h
							.db()
							.transaction()
							.execute((tx) =>
								confirmLookupJsonComparison(tx, key, progress, openId),
							),
					discard: (progress) =>
						discardLookupJsonComparison(h.db(), key, progress),
				},
			});
		const checkpoint = {
			kind: "stopped",
			writes: 0,
			stop: { kind: "checkpoint" },
		};
		await expect(nextRequest()).resolves.toMatchObject(checkpoint);
		expect((await journal.read()).comparison?.offset).toBe(3000);
		for (let wave = 0; wave < 2; wave++)
			await expect(nextRequest()).resolves.toMatchObject(checkpoint);
		await expect(nextRequest(1001)).resolves.toMatchObject(checkpoint);
		const ids = remote.map(({ id }) => id);
		expect(details).toEqual(ids);
		const oldDigest = remote[5].digest;
		remote[5] = { ...remote[5], digest: "f".repeat(64) };
		await expect(nextRequest()).resolves.toMatchObject({
			kind: "stopped",
			writes: 0,
			stop: { kind: "review", reason: "rows-changed" },
		});
		expect((await journal.read()).comparison).toBeUndefined();

		// After review and recovery, check two full observations.
		remote[5] = { ...remote[5], digest: oldDigest };
		details.length = 0;
		addRowAfterSecondPass = true;
		await expect(nextRequest(20002)).resolves.toMatchObject({
			kind: "stopped",
			writes: 0,
			stop: { kind: "review", reason: "rows-changed" },
		});
		expect(details).toEqual([...ids, ...ids]);
		expect((await journal.read()).comparison).toBeUndefined();
		addRowAfterSecondPass = false;
		countReads = 0;
		details.length = 0;
		for (let wave = 0; wave < 6; wave++)
			await expect(nextRequest()).resolves.toMatchObject(checkpoint);
		await expect(nextRequest()).resolves.toMatchObject({
			kind: "published",
			writes: 0,
			remoteTableId: table.id,
		});
		expect(countReads).toBe(8);
		expect(details).toEqual([...ids, ...ids]);
		expect((await journal.read()).comparison).toBeUndefined();

		// Changing five saved rows takes three requests. Retain the initial
		// complete baseline across our own acknowledged operations, then
		// independently compare the resulting destination before release.
		countReads = 0;
		details.length = 0;
		const renamedIndexes = [4, 40, 2300, 4070, 9200];
		const edited = local.map((row, index) =>
			renamedIndexes.includes(index)
				? { ...row, content: content(`updated-${index}`) }
				: row,
		);
		const binding = "b".repeat(64);
		const writeRequest = () =>
			publishLookupTableJson({
				hq: boundedPeer,
				journal: journalFor(key),
				definition: DEFINITION,
				rows: edited,
				holdMs: HOLD_MS,
				now: () => tick,
				writeBudget: { requests: 2, until: Number.MAX_SAFE_INTEGER },
				comparison: {
					binding: "same-scoped-table",
					until: tick + 3000,
					save: (progress) => saveLookupJsonComparison(h.db(), key, progress),
					confirm: (progress, openId) =>
						h
							.db()
							.transaction()
							.execute((tx) =>
								confirmLookupJsonComparison(tx, key, progress, openId),
							),
					discard: (progress) =>
						discardLookupJsonComparison(h.db(), key, progress),
				},
				writeBatch: {
					binding,
					begin: (revision) =>
						h
							.db()
							.transaction()
							.execute((tx) =>
								beginLookupJsonWriteBatch(tx, key, revision, binding),
							),
					end: (revision) =>
						h
							.db()
							.transaction()
							.execute((tx) =>
								beginLookupJsonWriteBatch(tx, key, revision, null, binding),
							),
				},
			});
		for (let wave = 0; wave < 6; wave++)
			await expect(writeRequest()).resolves.toMatchObject(checkpoint);
		await expect(writeRequest()).resolves.toMatchObject({
			...checkpoint,
			writes: 2,
		});
		await expect(writeRequest()).resolves.toMatchObject({
			...checkpoint,
			writes: 2,
		});
		expect(countReads).toBe(9);
		await expect(writeRequest()).resolves.toMatchObject({
			...checkpoint,
			writes: 1,
		});
		for (let wave = 0; wave < 5; wave++)
			await expect(writeRequest()).resolves.toMatchObject(checkpoint);
		await expect(writeRequest()).resolves.toMatchObject({
			kind: "published",
			writes: 0,
		});
		expect(countReads).toBe(24);
		expect(writes).toEqual(renamedIndexes.map((index) => ids[index]));
		expect(remote.map(({ id }) => id)).toEqual(ids);
		expect((await journal.read()).writeBatchBinding).toBeUndefined();
		/* Twenty-odd publish requests compare 10,001 rows in Postgres-held
		 * windows, about 100,000 row checks in all. */
	}, 60_000);

	it("holds earlier resource checks across a multi-table continuation and invalidates them on other writes", async () => {
		const { key, hq } = await setup();
		await expect(
			publish(hq, journalFor(key), rows("a", "b")),
		).resolves.toMatchObject({
			kind: "published",
		});
		const journal = journalFor(key);
		const destination = await journal.read();
		if (destination.revision === null)
			throw new Error("Missing destination revision");
		const revision = destination.revision;
		const binding = "c".repeat(64);
		await expect(
			h
				.db()
				.transaction()
				.execute((tx) =>
					markLookupJsonPublishVerified(tx, key, revision, binding),
				),
		).resolves.toBe(true);
		const readReceipts = () =>
			h
				.db()
				.transaction()
				.execute((tx) => completeLookupJsonPublish(tx, [{ key, binding }]));
		await expect(readReceipts()).resolves.toBe(true);
		await expect(readReceipts()).resolves.toBe(false);
		await expect(
			h
				.db()
				.transaction()
				.execute((tx) =>
					markLookupJsonPublishVerified(tx, key, revision, binding),
				),
		).resolves.toBe(true);
		await expect(
			publish(hq, journalFor(key, "another-app"), [
				renamed("a", "moved"),
				...rows("b"),
			]),
		).resolves.toMatchObject({ kind: "published", writes: 1 });
		await expect(readReceipts()).resolves.toBe(false);
	});

	it("reopens only a changed paged row and retains its remote identity", async () => {
		const { key, hq } = await setup();
		await expect(
			publish(hq, journalFor(key), rows("a", "b", "c")),
		).resolves.toMatchObject({ kind: "published", writes: 5 });
		const ids = hq.view().map((item) => item.id);
		hq.sent.length = 0;
		const reopened: string[] = [];
		const local = ["a", "b", "c"].map((name) => ({
			novaRowId: rowId(name),
			contentDigest: lookupJsonRowDigest(content(name === "b" ? "new" : name)),
			async readContent() {
				reopened.push(name);
				return content(name === "b" ? "new" : name);
			},
		}));
		await expect(publish(hq, journalFor(key), local)).resolves.toMatchObject({
			kind: "published",
			writes: 1,
		});
		expect(reopened).toEqual(["b"]);
		expect(hq.view().map((item) => [item.id, item.name])).toEqual([
			[ids[0], "a"],
			[ids[1], "new"],
			[ids[2], "c"],
		]);
		const admitted = await journalStates();
		hq.sent.length = 0;
		const changedAgain = {
			...local[1],
			contentDigest: lookupJsonRowDigest(content("older")),
		};
		await expect(
			publish(hq, journalFor(key), [local[0], changedAgain, local[2]]),
		).rejects.toMatchObject({ code: "conflict" });
		expect(hq.sent).toEqual([]);
		expect(await journalStates()).toEqual(admitted);
	});

	it("appends, changes, moves and removes rows by their ids, keeping every other row's id", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a", "b", "c", "d"));
		const before = new Map(hq.view().map((row) => [row.name, row.id]));
		hq.sent.length = 0;

		/* b removed, c renamed to c2, d moved before a, e appended. */
		const result = await publish(hq, journalFor(key), [
			...rows("d", "a"),
			renamed("c", "c2"),
			...rows("e"),
		]);
		expect(result).toMatchObject({ kind: "published" });
		expect(hq.view()).toEqual([
			{ id: before.get("d"), name: "d" },
			{ id: before.get("a"), name: "a" },
			{ id: before.get("c"), name: "c2" },
			{ id: expect.any(String), name: "e" },
		]);
		expect(hq.sent.filter((line) => line.startsWith("DELETE"))).toEqual([
			`DELETE ${before.get("b")?.slice(-2)}`,
		]);
		/* The append kept CommCare HQ's own rank, which already follows c2. */
		expect(hq.sent.filter((line) => line.startsWith("POST"))).toEqual([
			"POST row",
		]);

		hq.sent.length = 0;
		expect(
			await publish(hq, journalFor(key), [
				...rows("d", "a"),
				renamed("c", "c2"),
				...rows("e"),
			]),
		).toMatchObject({ kind: "published", writes: 0 });
		expect(hq.sent).toEqual([]);
	});

	it("moves an inserted row from CommCare HQ's appended rank to its place in Nova's order", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a", "c"));
		hq.sent.length = 0;
		/* No integer lies between a (0) and c (1): c moves out to a spaced
		 * rank first, then b is appended at CommCare HQ's 2049, after c, and
		 * moved back between them. */
		const result = await publish(hq, journalFor(key), rows("a", "b", "c"));
		expect(result).toMatchObject({ kind: "published", writes: 3 });
		expect(hq.sent).toEqual([
			expect.stringMatching(/^PUT ..@2048$/),
			"POST row",
			expect.stringMatching(/^PUT ..@1024$/),
		]);
		expect(hq.view().map((row) => row.name)).toEqual(["a", "b", "c"]);
	});

	it("settles an update whose answer was lost by reading the row, and goes on", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a", "b"));
		hq.sent.length = 0;
		hq.faults.push("lose-answer");
		const result = await publish(hq, journalFor(key), [
			renamed("a", "a2"),
			...rows("b"),
		]);
		expect(result).toMatchObject({ kind: "published", writes: 1 });
		expect(hq.view().map((row) => row.name)).toEqual(["a2", "b"]);
		expect((await journalStates()).at(-1)).toBe("update-row:applied");
	});

	it("waits on a lost request until it can no longer land, then sends it once more", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a"));
		hq.sent.length = 0;
		hq.faults.push("lose-request");
		const wanted = [renamed("a", "a2")];
		const stopped = await publish(hq, journalFor(key), wanted);
		expect(stopped).toMatchObject({
			kind: "stopped",
			stop: { kind: "unknown-outcome" },
		});
		/* Within the hold, a retry sends nothing over the open request. */
		expect(await publish(hq, journalFor(key), wanted)).toMatchObject({
			kind: "stopped",
			stop: { kind: "unknown-outcome" },
			writes: 0,
		});
		expect(hq.sent).toEqual([expect.stringMatching(/^PUT /)]);

		const later = () => Date.now() + HOLD_MS + 1;
		const resumed = await publish(hq, journalFor(key), wanted, later);
		expect(resumed).toMatchObject({ kind: "published", writes: 1 });
		expect(hq.view().map((row) => row.name)).toEqual(["a2"]);
		expect(await journalStates()).toEqual([
			"create-table:applied",
			"update-table:applied",
			"create-row:applied",
			"update-row:not-applied",
			"update-row:applied",
		]);
	});

	it.each(["present", "removed"] as const)(
		"resumes an unacknowledged row after full readback with the selection %s",
		async (selection) => {
			const { key, hq } = await setup();
			await publish(hq, journalFor(key), rows("a"));
			hq.sent.length = 0;
			hq.faults.push("lose-answer");
			const wanted = rows("a", "b");
			expect(await publish(hq, journalFor(key), wanted)).toMatchObject({
				kind: "stopped",
				stop: { kind: "unnamed-row" },
			});
			/* The row is there with exactly Nova's values, and it stays a stranger:
			 * the next publish, even long after, writes nothing over it. */
			expect(hq.view().map((row) => row.name)).toEqual(["a", "b"]);
			hq.sent.length = 0;
			expect(
				await publish(
					hq,
					journalFor(key),
					wanted,
					() => Date.now() + 2 * HOLD_MS,
				),
			).toMatchObject({
				kind: "stopped",
				stop: { kind: "unnamed-row" },
				writes: 0,
			});
			expect(hq.sent).toEqual([]);
			expect((await journalStates()).at(-1)).toBe("create-row:review");
			const destination = await readLookupJsonDestination(h.db(), key);
			const table = (await hq.listTables())[0];
			const [first, added] = await hq.readRows(table);
			if (!destination.open) throw new Error("expected the interrupted row");
			const operationId = destination.open.id;
			await h
				.db()
				.transaction()
				.execute((tx) =>
					selectLookupJsonCreateInTransaction(
						tx,
						key,
						operationId,
						added.id,
						"editor",
					),
				);
			const original = hq.rows.get(first.id);
			if (!original) throw new Error("expected the existing row");
			hq.rows.set(first.id, {
				...original,
				content: content("changed-outside-nova"),
			});
			const later = () => Date.now() + 2 * HOLD_MS;
			expect(await publish(hq, journalFor(key), wanted, later)).toMatchObject({
				kind: "stopped",
				stop: { kind: "review", reason: "rows-changed" },
				writes: 0,
			});
			hq.rows.set(first.id, original);
			if (selection === "removed") hq.rows.delete(added.id);
			expect(await publish(hq, journalFor(key), wanted, later)).toMatchObject({
				kind: "published",
				writes: selection === "removed" ? 1 : 0,
			});
			const adopted = await readLookupJsonDestination(h.db(), key);
			expect(adopted.open).toBeNull();
			expect(adopted.ledger?.rows.map(({ remoteId }) => remoteId)).toEqual(
				hq.view().map(({ id }) => id),
			);
			expect(adopted.ledger?.rows[0]?.remoteId).toBe(first.id);
			if (selection === "present")
				expect(adopted.ledger?.rows[1]?.remoteId).toBe(added.id);
			else expect(adopted.ledger?.rows[1]?.remoteId).not.toBe(added.id);
		},
	);

	it("recovers a lost create acknowledgement by the marked empty identity", async () => {
		const { key, hq } = await setup();
		hq.faults.push("lose-answer", "lose-answer");
		const result = await publish(hq, journalFor(key), rows("a"));
		expect(result).toMatchObject({ kind: "published", writes: 3 });
		expect(hq.sent).toEqual(["POST table", "PUT table", "POST row"]);
		const [table] = await hq.listTables();
		expect(table.itemAttributes).toEqual(DEFINITION.itemAttributes);
		const held = await readLookupJsonDestination(h.db(), key);
		expect(held.ledger?.remoteTableId).toBe(table.id);
		expect(held.pendingFixtureActivation).toBeUndefined();
		expect(await journalStates()).toEqual([
			"create-table:applied",
			"update-table:applied",
			"create-row:applied",
		]);
	});

	it("leaves a same-tag replacement alone even after an acknowledged create", async () => {
		const { key, hq } = await setup();
		const create = hq.createTable.bind(hq);
		hq.createTable = async (definition) => {
			const acknowledgement = await create(definition);
			hq.tables.clear();
			await create(DEFINITION);
			return acknowledgement;
		};
		const result = await publish(hq, journalFor(key), rows("a"));
		expect(result).toMatchObject({
			kind: "stopped",
			stop: { kind: "unexpected-outcome" },
			writes: 1,
		});
		expect(hq.sent).toEqual(["POST table", "POST table"]);
		expect(hq.rows.size).toBe(0);
		expect((await readLookupJsonDestination(h.db(), key)).ledger).toBeNull();
	});

	it("requires exact manual recovery for a journaled create from before the witness", async () => {
		const { key, hq } = await setup();
		const journal = journalFor(key);
		await journal.admit(
			{
				kind: "create-table",
				tag: DEFINITION.tag,
				definitionDigest: lookupJsonDefinitionDigest(DEFINITION),
			},
			null,
		);
		await hq.createTable(DEFINITION);
		const wanted = rows("a");
		const result = await publish(hq, journalFor(key), wanted);
		expect(result).toMatchObject({
			kind: "stopped",
			stop: { kind: "unnamed-table" },
			writes: 0,
		});
		const destination = await readLookupJsonDestination(h.db(), key);
		const [created] = await hq.listTables();
		if (!destination.open) throw new Error("expected the interrupted table");
		const operationId = destination.open.id;
		expect(hq.sent).toEqual(["POST table"]);
		await h
			.db()
			.transaction()
			.execute((tx) =>
				selectLookupJsonCreateInTransaction(
					tx,
					key,
					operationId,
					created.id,
					"editor",
				),
			);
		const later = () => Date.now() + 2 * HOLD_MS;
		expect(await publish(hq, journalFor(key), wanted, later)).toMatchObject({
			kind: "published",
			writes: 1,
		});
		expect(
			(await readLookupJsonDestination(h.db(), key)).ledger?.remoteTableId,
		).toBe(created.id);
		expect(await journalStates()).toEqual([
			"create-table:applied",
			"create-row:applied",
		]);
	});

	it("resumes a publish stopped between an admission and its request exactly once", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a"));
		/* The process stops after journaling a delete, before sending it. */
		const destination = await readLookupJsonDestination(h.db(), key);
		const [held] = destination.ledger?.rows ?? [];
		if (held === undefined) throw new Error("expected a row");
		await h
			.db()
			.transaction()
			.execute((tx) =>
				journalLookupJsonOperation(tx, key, {
					expectedRevision: destination.revision,
					appId: "app-one",
					actorUserId: ACTOR,
					entry: {
						kind: "delete-row",
						rowId: held.novaRowId,
						remoteId: held.remoteId,
						before: { sortKey: held.sortKey, digest: held.digest },
					},
				}),
			);
		hq.sent.length = 0;
		expect(await publish(hq, journalFor(key), [])).toMatchObject({
			kind: "stopped",
			stop: { kind: "unknown-outcome" },
			writes: 0,
		});
		const later = () => Date.now() + HOLD_MS + 1;
		expect(await publish(hq, journalFor(key), [], later)).toMatchObject({
			kind: "published",
			writes: 1,
		});
		expect(hq.sent).toEqual([`DELETE ${held.remoteId.slice(-2)}`]);
		expect(hq.view()).toEqual([]);
	});

	it("writes nothing over a row changed in CommCare HQ since the ledger", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a", "b"));
		const [first] = hq.view();
		const edited = hq.rows.get(first?.id ?? "");
		if (edited === undefined) throw new Error("expected a row");
		hq.rows.set(first?.id ?? "", { ...edited, content: content("edited") });
		hq.sent.length = 0;
		expect(
			await publish(hq, journalFor(key), [renamed("a", "a2"), ...rows("b")]),
		).toMatchObject({
			kind: "stopped",
			stop: { kind: "review", reason: "rows-changed" },
			writes: 0,
		});
		expect(hq.sent).toEqual([]);
	});

	it("writes nothing over a row a person changes in CommCare HQ between two of Nova's requests", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a", "b"));
		const [first, second] = hq.view();
		hq.sent.length = 0;
		/* Nova renames both rows. Once its first request is admitted, a person
		 * edits the second row in CommCare HQ, after the plan read it. */
		let admissions = 0;
		const journal = journalFor(key, "app-one", {
			async beforeAdmit() {
				if (++admissions !== 2) return;
				const held = hq.rows.get(second?.id ?? "");
				if (held === undefined) throw new Error("expected a row");
				hq.rows.set(second?.id ?? "", { ...held, content: content("theirs") });
			},
		});
		/* The edit lands after the second admission's recheck, so it is seen by
		 * the read of the row just before its request. */
		const result = await publish(hq, journal, [
			renamed("a", "a2"),
			renamed("b", "b2"),
		]);
		expect(result).toMatchObject({
			kind: "stopped",
			stop: { kind: "review", reason: "rows-changed" },
			writes: 1,
		});
		expect(hq.sent.map((line) => line.split("@")[0])).toEqual([
			`PUT ${first?.id?.slice(-2)}`,
		]);
		expect(hq.view()).toEqual([
			{ id: first?.id, name: "a2" },
			{ id: second?.id, name: "theirs" },
		]);
	});

	it("sends nothing for a row a person deletes in CommCare HQ between two of Nova's requests", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a", "b"));
		const [first, second] = hq.view();
		hq.sent.length = 0;
		let admissions = 0;
		const journal = journalFor(key, "app-one", {
			async beforeAdmit() {
				if (++admissions === 2) hq.rows.delete(second?.id ?? "");
			},
		});
		expect(
			await publish(hq, journal, [renamed("a", "a2"), renamed("b", "b2")]),
		).toMatchObject({
			kind: "stopped",
			stop: { kind: "review", reason: "rows-changed" },
			writes: 1,
		});
		expect(hq.sent.map((line) => line.split("@")[0])).toEqual([
			`PUT ${first?.id?.slice(-2)}`,
		]);
		/* The request that was never sent is settled, not left open. */
		expect(await journalStates()).toEqual(
			expect.arrayContaining(["update-row:not-applied"]),
		);
		expect(
			(await journalStates()).filter((entry) =>
				/:(admitted|uncertain)$/.test(entry),
			),
		).toEqual([]);
	});

	it("sends nothing for a row it could not read just before its request, and sends it on the next publish", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a"));
		const [only] = hq.view();
		hq.sent.length = 0;
		hq.failRowReads = 1;
		expect(
			await publish(hq, journalFor(key), [renamed("a", "a2")]),
		).toMatchObject({
			kind: "stopped",
			stop: { kind: "read-failed" },
			writes: 0,
		});
		expect(hq.sent).toEqual([]);
		expect(hq.view()).toEqual([{ id: only?.id, name: "a" }]);
		expect(
			(await journalStates()).filter((entry) =>
				/:(admitted|uncertain)$/.test(entry),
			),
		).toEqual([]);

		/* Nothing was sent, so nothing waits on a hold: the next publish
		 * reads the row and sends the change. */
		expect(
			await publish(hq, journalFor(key), [renamed("a", "a2")]),
		).toMatchObject({ kind: "published", writes: 1 });
		expect(hq.view()).toEqual([{ id: only?.id, name: "a2" }]);
	});

	it("stops at a request CommCare HQ refuses, and sends nothing after it", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a"));
		hq.sent.length = 0;
		hq.faults.push("refuse");
		expect(
			await publish(hq, journalFor(key), rows("a", "b", "c")),
		).toMatchObject({
			kind: "stopped",
			stop: { kind: "refused" },
			writes: 1,
		});
		expect(hq.sent).toEqual(["POST row"]);
		expect(
			await publish(hq, journalFor(key), rows("a", "b", "c")),
		).toMatchObject({
			kind: "published",
		});
		expect(hq.view().map((row) => row.name)).toEqual(["a", "b", "c"]);
	});

	it("makes the plan again where another publisher moved the ledger between the plan and the admission", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a"));
		let raced = false;
		const racing = journalFor(key, "app-one", {
			async beforeAdmit() {
				if (raced) return;
				raced = true;
				/* Another app of the Project publishes the same change first. */
				await publish(hq, journalFor(key, "app-two"), rows("a", "b"));
			},
		});
		hq.sent.length = 0;
		const result = await publish(hq, racing, rows("a", "b"));
		expect(result).toMatchObject({ kind: "published", writes: 0 });
		/* One row create, by the other publisher: no second copy of b. */
		expect(hq.sent).toEqual(["POST row"]);
		expect(hq.view().map((row) => row.name)).toEqual(["a", "b"]);
	});

	it("does not take a tag CommCare HQ already holds under another table", async () => {
		const { key, hq } = await setup();
		await hq.createTable(DEFINITION);
		hq.sent.length = 0;
		expect(await publish(hq, journalFor(key), rows("a"))).toMatchObject({
			kind: "stopped",
			stop: { kind: "review", reason: "tag-held-elsewhere" },
			writes: 0,
		});
		expect(hq.sent).toEqual([]);
	});

	it("puts a table given a new export tag there as a new table, and leaves the one under the old tag as it is", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a", "b"));
		const [old] = hq.tables.values();
		const oldRows = new Map(hq.rows);
		/* A column was added, which the old table can't take, and the table
		 * was given a new export tag. */
		const retagged: HqLookupJsonDefinition = {
			tag: "kinds",
			fields: [...DEFINITION.fields, { name: "note", properties: [] }],
			itemAttributes: DEFINITION.itemAttributes,
		};
		const local = rows("a", "b").map((row) => ({
			...row,
			content: {
				...row.content,
				fields: {
					...row.content.fields,
					note: [{ value: "", properties: {} }],
				},
			},
		}));
		const publishRetagged = (refuse = false) => {
			hq.sent.length = 0;
			if (refuse) hq.faults.push("refuse");
			return publishLookupTableJson({
				hq,
				journal: journalFor(key),
				definition: retagged,
				rows: local,
				holdMs: HOLD_MS,
			});
		};

		/* A create CommCare HQ refuses leaves the ledger of the old table. */
		expect(await publishRetagged(true)).toMatchObject({
			kind: "stopped",
			stop: { kind: "refused" },
			remoteTableId: null,
		});
		expect((await readLookupJsonDestination(h.db(), key)).ledger).toMatchObject(
			{
				remoteTableId: old?.id,
				tag: "types",
			},
		);

		const result = await publishRetagged();
		expect(result).toMatchObject({ kind: "published", writes: 4 });
		expect(hq.sent).toEqual([
			"POST table",
			"PUT table",
			"POST row",
			"POST row",
		]);
		const created = [...hq.tables.values()].find((t) => t.tag === "kinds");
		expect(result).toMatchObject({ remoteTableId: created?.id });
		/* The table under the old tag and its rows are untouched. */
		expect(hq.tables.get(old?.id ?? "")).toEqual(old);
		for (const [id, row] of oldRows) expect(hq.rows.get(id)).toEqual(row);
		const destination = await readLookupJsonDestination(h.db(), key);
		expect(destination.ledger).toMatchObject({
			remoteTableId: created?.id,
			tag: "kinds",
		});
		expect(
			destination.ledger?.rows.every(
				(row) => hq.rows.get(row.remoteId)?.tableId === created?.id,
			),
		).toBe(true);
		expect(destination.ledger?.rows).toHaveLength(2);

		/* And the next publish under the new tag writes nothing. */
		expect(await publishRetagged()).toMatchObject({
			kind: "published",
			writes: 0,
		});
	});

	it("keeps at most one open operation per destination", async () => {
		const { key } = await setup();
		const create = (expectedRevision: string | null) =>
			h
				.db()
				.transaction()
				.execute((tx) =>
					journalLookupJsonOperation(tx, key, {
						expectedRevision,
						appId: "app-one",
						actorUserId: ACTOR,
						entry: {
							kind: "create-table",
							tag: "types",
							definitionDigest: "a".repeat(64),
						},
					}),
				);
		expect(await create(null)).toMatchObject({ kind: "journaled" });
		expect(await create(null)).toEqual({ kind: "busy" });
	});

	it("journals a write from any transaction while no rewrite window is open, and only under the window's binding while one is", async () => {
		const { key, hq } = await setup();
		await publish(hq, journalFor(key), rows("a"));
		const binding = "b".repeat(64);
		const journalAgain = (rewriteBinding?: string) =>
			h
				.db()
				.transaction()
				.execute(async (tx) => {
					if (rewriteBinding !== undefined)
						await sql`SELECT set_config('nova.lookup_rewrite_binding', ${rewriteBinding}, true)`.execute(
							tx,
						);
					const inserted = await sql`
						INSERT INTO public.lookup_json_operations
							(project_id, server, domain, table_id, app_id, actor_user_id, kind,
							 row_id, remote_id, intended, before, state, result_remote_id, settled_at)
						SELECT project_id, server, domain, table_id, app_id, actor_user_id, kind,
							row_id, remote_id, intended, before, state, result_remote_id, settled_at
						FROM public.lookup_json_operations
						WHERE table_id = ${key.tableId} AND kind = 'create-row' AND state = 'applied'
						LIMIT 1`.execute(tx);
					return Number(inserted.numAffectedRows);
				});
		await expect(journalAgain()).resolves.toBe(1);
		await h
			.db()
			.updateTable("lookup_json_destinations")
			.set({
				rewrite_window: JSON.stringify({
					binding,
					actorId: ACTOR,
					expiresAt: new Date(Date.now() + HOLD_MS).toISOString(),
				}),
			})
			.where("project_id", "=", key.projectId)
			.where("table_id", "=", key.tableId)
			.execute();
		await expect(journalAgain()).rejects.toThrow(
			"The lookup rewrite needs its approved window",
		);
		await expect(journalAgain(binding)).resolves.toBe(1);
	});
});
