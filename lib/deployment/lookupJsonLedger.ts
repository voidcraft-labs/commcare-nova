import "server-only";

/**
 * The destination ledger of lookup tables Nova publishes through CommCare
 * HQ's JSON resources, and the journal of each request it sends there.
 *
 * A destination is one Nova table on one project space (`server`, `domain`),
 * keyed by the Project, not the app: every app of the Project that publishes
 * the table there shares the one mapping of Nova row UUIDs to the row ids
 * CommCare HQ minted, so a second app's publish of unchanged rows writes
 * nothing. Identity is that mapping; a rank or a value never identifies a
 * row.
 *
 * Every request is journaled before it is sent, in the transaction that
 * rechecks Nova's authority over the table (`store.ts::admitLookupJsonWrite`),
 * and settled when its outcome is known. At most one operation per
 * destination is open, by a unique index over the open states, and every
 * admission locks the destination row and compares its revision with the one
 * the caller planned over, so two publishers of one table, from any of the
 * Project's apps, take turns and never send over each other's plan. An
 * operation stays open while its outcome is unknown (`uncertain`) or a
 * person must look at what CommCare HQ holds (`review`), which keeps every
 * later write to that table waiting until a read settles it.
 */

import { type Kysely, sql, type Transaction } from "kysely";
import { v7 } from "uuid";
import type { LookupRestoreCursor } from "@/lib/commcare/hq/lookupRestore";
import type { AppDatabase } from "@/lib/db/pg";
import type { LookupRowId, LookupTableId } from "@/lib/domain/lookupIds";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	type LookupJsonLedger,
	type LookupJsonOperation,
	type LookupJsonRemote,
	lookupJsonDefinitionDigest,
} from "./lookupJsonPlan";

type Db = Kysely<AppDatabase> | Transaction<AppDatabase>;

/** One Nova table on one project space. */
export interface LookupJsonDestinationKey {
	readonly projectId: string;
	readonly server: string;
	readonly domain: string;
	readonly tableId: LookupTableId;
}

/** What one journaled request intends, and what it found, by kind. */
export type LookupJsonJournalEntry =
	| Extract<LookupJsonOperation, { kind: "update-distribution" }>
	| {
			readonly kind: "update-assignments";
			readonly remoteId: string;
			readonly tag: string;
			readonly beforeDigest: string;
			readonly ownerDigest: string;
			readonly directoryDigest: string;
			readonly nativeAssignmentDigest: string;
			readonly acknowledged?: true;
			readonly priorRestoreVerification?: true;
	  }
	| {
			readonly kind: "update-retained-attributes";
			readonly remoteId: string;
			readonly tag: string;
			readonly beforeDigest: string;
			readonly definitionDigest: string;
	  }
	| {
			readonly kind: "update-table";
			readonly remoteId: string;
			readonly tag: string;
			readonly definitionDigest: string;
			readonly beforeDigest: string;
			readonly fixture: { readonly count: number; readonly digest: string };
			readonly activateFixture?: true;
			readonly retireItemAttributes?: true;
	  }
	| {
			readonly kind: "create-table";
			readonly tag: string;
			readonly definitionDigest: string;
			readonly creationWitness?: LookupJsonCreationWitness;
	  }
	| {
			readonly kind: "create-row";
			readonly rowId: string;
			/** The rank the plan wanted; CommCare HQ gives its own. */
			readonly sortKey: number;
			readonly digest: string;
	  }
	| {
			readonly kind: "update-row";
			readonly rowId: string;
			readonly remoteId: string;
			readonly sortKey: number;
			readonly digest: string;
			readonly before: { readonly sortKey: number; readonly digest: string };
	  }
	| {
			readonly kind: "delete-row";
			readonly rowId: string;
			readonly remoteId: string;
			readonly before: { readonly sortKey: number; readonly digest: string };
	  };

/** The creation marker stays on the remote schema only while it is rowless. */
export interface LookupJsonCreationWitness {
	readonly attribute: string;
	readonly empty: { readonly count: 0; readonly digest: string };
}

export interface LookupJsonFixtureActivation {
	readonly count: number;
	readonly digest: string;
	readonly afterRowRewrite?: true;
	readonly creation?: {
		readonly attribute: string;
		readonly emptyDigest: string;
	};
}

/** A publisher reviews one concrete rewrite before starting its HQ window. */
export interface LookupJsonRewriteWindow {
	readonly actorId: string;
	readonly connectionDigest: string;
	readonly definitionRevision: string;
	readonly rowsRevision: string;
	readonly readerDigest: string;
	readonly readerNames: readonly string[];
	readonly binding: string;
	readonly remoteTableId: string;
	readonly revision: string;
	readonly requestedAt: string;
	readonly expiresAt?: string;
	readonly changesExistingColumns?: boolean;
	readonly interrupted?: boolean;
	readonly verifiedDuringEarlierWindow?: boolean;
}

/** What a request for a rewrite window found. */
export type LookupJsonRewriteRequest =
	| "requested"
	/** The requester's own running window ended for this request: their
	 * table changed since they started it. */
	| "replaced"
	/** As `replaced`, where the table is unchanged but the apps reading it
	 * are not the ones the window was started for. */
	| "replaced-readers"
	/** As `replaced`, where the table and its readers are unchanged: the
	 * window was started for another publish of the same update (another
	 * app's, or over another connection). */
	| "replaced-elsewhere"
	| "held"
	| "stale"
	| "busy";

export function activeLookupJsonRewriteWindow(
	window: LookupJsonRewriteWindow | undefined,
	now: number,
): boolean {
	return window?.expiresAt !== undefined && Date.parse(window.expiresAt) > now;
}

/**
 * Ask for a window over one exact plan. `held` where another person's window
 * is running, whichever apps read the table now: that person is coordinating
 * the pause and may be writing under it, so nothing replaces it until it
 * ends. The person who started a running window may replace it with a
 * request for this plan: the window approved only the plan it was started
 * for, so it ends here and they start one for this plan on Project data. The
 * answer says what differs, so the person is told the true reason: their
 * table changed (`replaced`), the apps reading it changed
 * (`replaced-readers`), or neither, and the window was started for another
 * publish of the same update (`replaced-elsewhere`).
 */
export async function requestLookupJsonRewriteWindow(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	input: Pick<
		LookupJsonRewriteWindow,
		| "actorId"
		| "binding"
		| "connectionDigest"
		| "remoteTableId"
		| "revision"
		| "definitionRevision"
		| "rowsRevision"
		| "readerDigest"
		| "readerNames"
		| "changesExistingColumns"
	>,
): Promise<LookupJsonRewriteRequest> {
	const held = await readLookupJsonDestination(tx, key, {
		lock: true,
		includeRows: false,
	});
	if (
		held.revision !== input.revision ||
		held.ledger?.remoteTableId !== input.remoteTableId
	)
		return "stale";
	if (held.open !== null) return "busy";
	const previous = held.rewriteWindow;
	const running = activeLookupJsonRewriteWindow(previous, Date.now());
	if (running && previous?.actorId !== input.actorId) return "held";
	if (
		previous?.expiresAt === undefined &&
		previous?.binding === input.binding &&
		previous.revision === input.revision &&
		previous.readerDigest === input.readerDigest
	)
		return "requested";
	await tx
		.updateTable("lookup_json_destinations")
		.set({
			rewrite_window: JSON.stringify({
				...input,
				changesExistingColumns:
					input.changesExistingColumns ||
					(previous?.remoteTableId === input.remoteTableId &&
						previous.changesExistingColumns === true),
				interrupted:
					previous?.interrupted ||
					(previous?.expiresAt !== undefined &&
						previous.revision !== held.revision),
				// The requester just completed both inventory passes at this
				// revision. Renewal preserves that observation for this exact
				// completed baseline, plan and population.
				verifiedDuringEarlierWindow:
					previous?.expiresAt !== undefined &&
					previous.binding === input.binding &&
					previous.readerDigest === input.readerDigest,
				requestedAt: new Date().toISOString(),
			}),
			write_batch_binding: null,
		})
		.where("project_id", "=", key.projectId)
		.where("server", "=", key.server)
		.where("domain", "=", key.domain)
		.where("table_id", "=", key.tableId)
		.execute();
	if (!running || previous?.actorId !== input.actorId) return "requested";
	if (
		previous.definitionRevision !== input.definitionRevision ||
		previous.rowsRevision !== input.rowsRevision ||
		previous.remoteTableId !== input.remoteTableId
	)
		return "replaced";
	return previous.readerDigest !== input.readerDigest
		? "replaced-readers"
		: "replaced-elsewhere";
}

export async function approveLookupJsonRewriteWindow(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	actorId: string,
	connectionDigest: string,
	requestedAt: string,
	revisions: Pick<
		LookupJsonRewriteWindow,
		"definitionRevision" | "rowsRevision"
	>,
	readerDigest: string,
	minutes = 30,
): Promise<string | null> {
	const held = await readLookupJsonDestination(tx, key, {
		lock: true,
		includeRows: false,
	});
	const window = held.rewriteWindow;
	if (
		window?.actorId !== actorId ||
		window.connectionDigest !== connectionDigest ||
		window.definitionRevision !== revisions.definitionRevision ||
		window.rowsRevision !== revisions.rowsRevision ||
		window.readerDigest !== readerDigest ||
		window.requestedAt !== requestedAt ||
		window.expiresAt !== undefined ||
		held.open !== null ||
		held.revision !== window.revision ||
		held.ledger?.remoteTableId !== window.remoteTableId
	)
		return null;
	const expiresAt = new Date(Date.now() + minutes * 60_000).toISOString();
	await tx
		.updateTable("lookup_json_destinations")
		.set({ rewrite_window: JSON.stringify({ ...window, expiresAt }) })
		.where("project_id", "=", key.projectId)
		.where("server", "=", key.server)
		.where("domain", "=", key.domain)
		.where("table_id", "=", key.tableId)
		.execute();
	return expiresAt;
}

/** An operation whose outcome the journal does not know yet, or that waits for a person. */
export type LookupJsonOpenOperation = LookupJsonJournalEntry & {
	readonly id: string;
	readonly state: "admitted" | "uncertain" | "review";
	readonly admittedAt: Date;
	readonly selectedRemoteId?: string;
};

/** A checked prefix of HQ's ordered inventory at a specific ledger revision. */
export interface LookupJsonComparison {
	readonly binding: string;
	readonly revision: string;
	/** Total rows checked across the required observations. */
	readonly offset: number;
}

/** Acknowledge the checked prefix only while the journal is still at the
 * observed revision. Contending readers can never move a shared prefix back. */
export async function saveLookupJsonComparison(
	db: Db,
	key: LookupJsonDestinationKey,
	comparison: LookupJsonComparison,
): Promise<boolean> {
	const result = await db
		.updateTable("lookup_json_destinations")
		.set({ inventory_comparison: JSON.stringify(comparison) })
		.where("project_id", "=", key.projectId)
		.where("server", "=", key.server)
		.where("domain", "=", key.domain)
		.where("table_id", "=", key.tableId)
		.where("revision", "=", comparison.revision)
		.where(sql<boolean>`(
			inventory_comparison IS NULL OR
			inventory_comparison->>'revision' <> ${comparison.revision} OR
			inventory_comparison->>'binding' <> ${comparison.binding} OR
			(inventory_comparison->>'offset')::integer < ${comparison.offset}
		)`)
		.executeTakeFirst();
	return Number(result.numUpdatedRows) === 1;
}

export async function discardLookupJsonComparison(
	db: Db,
	key: LookupJsonDestinationKey,
	comparison: LookupJsonComparison,
): Promise<void> {
	await db
		.updateTable("lookup_json_destinations")
		.set({ inventory_comparison: null })
		.where("project_id", "=", key.projectId)
		.where("server", "=", key.server)
		.where("domain", "=", key.domain)
		.where("table_id", "=", key.tableId)
		.where(
			sql<boolean>`inventory_comparison = ${JSON.stringify(comparison)}::jsonb`,
		)
		.execute();
}

/** Consume the last observed prefix only if the same ledger and no open
 * write still hold. Take the lock before reading journal state. */
export async function confirmLookupJsonComparison(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	comparison: LookupJsonComparison,
	openId: string | null,
): Promise<boolean> {
	const held = await readLookupJsonDestination(tx, key, {
		lock: true,
		includeRows: false,
	});
	if (
		(held.open?.id ?? null) !== openId ||
		held.revision !== comparison.revision
	)
		return false;
	const result = await tx
		.updateTable("lookup_json_destinations")
		.set({ inventory_comparison: null })
		.where("project_id", "=", key.projectId)
		.where("server", "=", key.server)
		.where("domain", "=", key.domain)
		.where("table_id", "=", key.tableId)
		.where((eb) =>
			comparison.offset === 0
				? eb.or([
						eb("inventory_comparison", "is", null),
						sql<boolean>`inventory_comparison = ${JSON.stringify(comparison)}::jsonb`,
					])
				: sql<boolean>`inventory_comparison = ${JSON.stringify(comparison)}::jsonb`,
		)
		.executeTakeFirst();
	return Number(result.numUpdatedRows) === 1;
}

/** Pin the complete observation before the first write in a multi-request
 * batch. The ledger's revision and the open-operation lock serialize it
 * with both writers and crash recovery. */
export async function beginLookupJsonWriteBatch(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	revision: string,
	binding: string | null,
	endingBinding?: string,
): Promise<boolean> {
	const held = await readLookupJsonDestination(tx, key, {
		lock: true,
		includeRows: false,
	});
	if (
		held.open !== null ||
		held.revision !== revision ||
		(endingBinding !== undefined && held.writeBatchBinding !== endingBinding)
	)
		return false;
	const result = await tx
		.updateTable("lookup_json_destinations")
		.set(
			binding === null && endingBinding !== undefined
				? {
						write_batch_binding: null,
						may_have_live_readers: true,
						rewrite_window: null,
					}
				: { write_batch_binding: binding },
		)
		.where("project_id", "=", key.projectId)
		.where("server", "=", key.server)
		.where("domain", "=", key.domain)
		.where("table_id", "=", key.tableId)
		.where("revision", "=", revision)
		.executeTakeFirst();
	return Number(result.numUpdatedRows) === 1;
}

/** Keep a table's completed observation while the same logical publish
 * checks its other tables. Any subsequent acknowledged write invalidates it.
 * CommCare HQ now holds what Nova holds, so the publisher's own window has
 * nothing left to cover and ends here, whichever plan it was started for.
 * Another person's running window is theirs to finish. */
export async function markLookupJsonPublishVerified(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	revision: string,
	binding: string,
	rewriteBinding?: string,
	actorId?: string,
): Promise<boolean> {
	const held = await readLookupJsonDestination(tx, key, {
		lock: true,
		includeRows: false,
	});
	const window = held.rewriteWindow;
	if (
		held.open !== null ||
		held.revision !== revision ||
		held.pendingFixtureActivation ||
		(activeLookupJsonRewriteWindow(window, Date.now()) &&
			window?.binding !== rewriteBinding &&
			(actorId === undefined || window?.actorId !== actorId))
	)
		return false;
	const result = await tx
		.updateTable("lookup_json_destinations")
		.set({
			write_batch_binding: null,
			verified_publish_binding: binding,
			may_have_live_readers: true,
			rewrite_window: null,
		})
		.where("project_id", "=", key.projectId)
		.where("server", "=", key.server)
		.where("domain", "=", key.domain)
		.where("table_id", "=", key.tableId)
		.executeTakeFirst();
	return Number(result.numUpdatedRows) === 1;
}

/** Finish one logical multi-table publish only while every checked
 * receipt still names its current ledger, with no writes in flight. */
export async function completeLookupJsonPublish(
	tx: Transaction<AppDatabase>,
	completed: readonly { key: LookupJsonDestinationKey; binding: string }[],
): Promise<boolean> {
	const ordered = [...completed].sort((a, b) =>
		a.key.tableId.localeCompare(b.key.tableId),
	);
	for (const { key, binding } of ordered) {
		const held = await readLookupJsonDestination(tx, key, {
			lock: true,
			includeRows: false,
		});
		if (held.open !== null || held.verifiedPublishBinding !== binding)
			return false;
	}
	for (const { key } of ordered)
		await tx
			.updateTable("lookup_json_destinations")
			.set({ verified_publish_binding: null })
			.where("project_id", "=", key.projectId)
			.where("server", "=", key.server)
			.where("domain", "=", key.domain)
			.where("table_id", "=", key.tableId)
			.execute();
	return true;
}

/** Index and owner facts came from HQ, so JSON can change rows under this
 * policy without rebuilding the native definition or rewriting assignments. */
export interface LookupJsonRetainedPolicy {
	readonly global: boolean;
	readonly indexedDeclarations: readonly number[];
	readonly indexedFieldSequence: readonly string[];
	readonly ownerDigest: string;
	readonly settledOwnerEdges?: true;
	readonly unmappedOwnerEdges?: true;
	readonly ownershipCursor?: LookupRestoreCursor;
	readonly assignmentEvidence?: true;
	readonly needsRestoreVerification?: true;
}

/** The destination as the ledger holds it. */
export interface LookupJsonDestination {
	/** Null where no destination row exists. */
	readonly revision: string | null;
	/** Null until a create is acknowledged and the table found under its tag. */
	readonly ledger: LookupJsonLedger | null;
	/** The tag a create was journaled under, while the table is not yet found. */
	readonly pendingTag: string | null;
	readonly open: LookupJsonOpenOperation | null;
	readonly comparison?: LookupJsonComparison;
	readonly retainedPolicy?: LookupJsonRetainedPolicy;
	readonly pendingFixtureActivation?: LookupJsonFixtureActivation;
	readonly mayHaveLiveReaders?: boolean;
	readonly rewriteWindow?: LookupJsonRewriteWindow;
	readonly writeBatchBinding?: string;
	readonly verifiedPublishBinding?: string;
}

/** How a sent request ended, as the journal settles it. */
export type LookupJsonSettlement =
	| {
			readonly kind: "applied";
			readonly remoteId?: string;
			readonly sortKey?: number;
	  }
	/** `heldSince`: where the settlement rests on the hold having passed,
	 * the admission time it was judged from. */
	| { readonly kind: "not-applied"; readonly heldSince?: Date }
	| { readonly kind: "assignment-acknowledged" }
	| { readonly kind: "uncertain" }
	| { readonly kind: "review" };

const OPEN_STATES = ["admitted", "uncertain", "review"] as const;

/**
 * A request judged unable to land had its hold started again while it was
 * judged: its publisher is sending it now
 * (`dispatchLookupJsonOperation`). Nothing is settled.
 */
export class LookupJsonHoldRestartedError extends Error {
	constructor() {
		super(
			"A lookup table's JSON request was sent while another publish judged it unable to land.",
		);
		this.name = "LookupJsonHoldRestartedError";
	}
}

function toEntry(row: {
	kind: string;
	row_id: string | null;
	remote_id: string | null;
	intended: Record<string, unknown>;
	before: Record<string, unknown> | null;
}): LookupJsonJournalEntry {
	const intended = row.intended;
	const before = row.before as {
		sortKey: number;
		digest: string;
	} | null;
	switch (row.kind) {
		case "create-table": {
			const witness = intended.creationWitness as
				| LookupJsonCreationWitness
				| undefined;
			if (
				witness !== undefined &&
				(!/^nova_create_[0-9a-f]{32}$/.test(witness?.attribute) ||
					witness.empty?.count !== 0 ||
					typeof witness.empty.digest !== "string")
			)
				break;
			return {
				kind: "create-table",
				tag: intended.tag as string,
				definitionDigest: intended.definitionDigest as string,
				...(witness !== undefined && { creationWitness: witness }),
			};
		}
		case "update-distribution":
			if (
				row.remote_id === null ||
				typeof intended.tag !== "string" ||
				typeof intended.isGlobal !== "boolean" ||
				typeof row.before?.isGlobal !== "boolean"
			)
				break;
			return {
				kind: "update-distribution",
				remoteId: row.remote_id,
				tag: intended.tag,
				isGlobal: intended.isGlobal,
				beforeGlobal: row.before.isGlobal,
			};
		case "update-assignments":
			if (
				row.remote_id === null ||
				typeof intended.tag !== "string" ||
				typeof intended.ownerDigest !== "string" ||
				typeof intended.directoryDigest !== "string" ||
				typeof intended.nativeAssignmentDigest !== "string" ||
				typeof row.before?.ownerDigest !== "string"
			)
				break;
			return {
				kind: "update-assignments",
				remoteId: row.remote_id,
				tag: intended.tag,
				ownerDigest: intended.ownerDigest,
				directoryDigest: intended.directoryDigest,
				nativeAssignmentDigest: intended.nativeAssignmentDigest,
				beforeDigest: row.before.ownerDigest,
				...(intended.acknowledged === true && { acknowledged: true as const }),
				...(row.before.priorRestoreVerification === true && {
					priorRestoreVerification: true as const,
				}),
			};
		case "update-retained-attributes":
			if (
				row.remote_id === null ||
				typeof intended.tag !== "string" ||
				typeof intended.definitionDigest !== "string" ||
				typeof row.before?.definitionDigest !== "string"
			)
				break;
			return {
				kind: "update-retained-attributes",
				remoteId: row.remote_id,
				tag: intended.tag,
				beforeDigest: row.before.definitionDigest,
				definitionDigest: intended.definitionDigest,
			};
		case "update-table": {
			const fixture = intended.fixture as
				| { count?: unknown; digest?: unknown }
				| undefined;
			if (
				row.remote_id === null ||
				!fixture ||
				typeof fixture.count !== "number" ||
				typeof fixture.digest !== "string"
			)
				break;
			return {
				kind: "update-table",
				remoteId: row.remote_id,
				tag: intended.tag as string,
				definitionDigest: intended.definitionDigest as string,
				beforeDigest: row.before?.definitionDigest as string,
				fixture: { count: fixture.count, digest: fixture.digest },
				...(intended.activateFixture === true && { activateFixture: true }),
				...(intended.retireItemAttributes === true && {
					retireItemAttributes: true,
				}),
			};
		}
		case "create-row":
			return {
				kind: "create-row",
				rowId: row.row_id as string,
				sortKey: intended.sortKey as number,
				digest: intended.digest as string,
			};
		case "update-row":
			if (before === null || row.remote_id === null) break;
			return {
				kind: "update-row",
				rowId: row.row_id as string,
				remoteId: row.remote_id,
				sortKey: intended.sortKey as number,
				digest: intended.digest as string,
				before,
			};
		case "delete-row":
			if (before === null || row.remote_id === null) break;
			return {
				kind: "delete-row",
				rowId: row.row_id as string,
				remoteId: row.remote_id,
				before,
			};
	}
	throw new Error(
		`A lookup table's JSON journal holds an operation Nova cannot read (${row.kind}).`,
	);
}

/** The destination, its ledger and its open operation, read together. */
export async function readLookupJsonDestination(
	db: Db,
	key: LookupJsonDestinationKey,
	options: { readonly lock?: boolean; readonly includeRows?: boolean } = {},
): Promise<LookupJsonDestination> {
	const scoped = {
		project_id: key.projectId,
		server: key.server,
		domain: key.domain,
		table_id: key.tableId,
	};
	const destination = options.lock
		? await db
				.selectFrom("lookup_json_destinations")
				.selectAll()
				.where("project_id", "=", scoped.project_id)
				.where("server", "=", scoped.server)
				.where("domain", "=", scoped.domain)
				.where("table_id", "=", scoped.table_id)
				.forUpdate()
				.executeTakeFirst()
		: await db
				.selectFrom("lookup_json_destinations")
				.selectAll()
				.where("project_id", "=", scoped.project_id)
				.where("server", "=", scoped.server)
				.where("domain", "=", scoped.domain)
				.where("table_id", "=", scoped.table_id)
				.executeTakeFirst();
	if (destination === undefined)
		return { revision: null, ledger: null, pendingTag: null, open: null };
	const rowsAtRevision = db
		.selectFrom("lookup_json_destination_rows")
		.select(["row_id", "remote_row_id", "sort_key", "digest"])
		.where("project_id", "=", scoped.project_id)
		.where("server", "=", scoped.server)
		.where("domain", "=", scoped.domain)
		.where("table_id", "=", scoped.table_id)
		.orderBy("sort_key")
		.orderBy("remote_row_id");
	const [rows, open] = await Promise.all([
		options.includeRows === false ? [] : rowsAtRevision.execute(),
		db
			.selectFrom("lookup_json_operations")
			.select([
				"id",
				"kind",
				"row_id",
				"remote_id",
				"intended",
				"before",
				"state",
				"admitted_at",
			])
			.where("project_id", "=", scoped.project_id)
			.where("server", "=", scoped.server)
			.where("domain", "=", scoped.domain)
			.where("table_id", "=", scoped.table_id)
			.where("state", "in", [...OPEN_STATES])
			.executeTakeFirst(),
	]);
	return {
		revision: String(destination.revision),
		ledger:
			destination.remote_table_id === null
				? null
				: {
						remoteTableId: destination.remote_table_id,
						tag: destination.tag,
						definitionDigest: destination.definition_digest,
						rows: rows.map((row) => ({
							novaRowId: row.row_id,
							remoteId: row.remote_row_id,
							sortKey: row.sort_key,
							digest: row.digest,
						})),
					},
		pendingTag: destination.remote_table_id === null ? destination.tag : null,
		...(destination.retained_policy && {
			retainedPolicy: destination.retained_policy,
		}),
		...(destination.verified_publish_binding && {
			verifiedPublishBinding: destination.verified_publish_binding,
		}),
		...(destination.write_batch_binding && {
			writeBatchBinding: destination.write_batch_binding,
		}),
		...(destination.inventory_comparison && {
			comparison: destination.inventory_comparison,
		}),
		...(destination.pending_fixture_activation && {
			pendingFixtureActivation: destination.pending_fixture_activation,
		}),
		mayHaveLiveReaders: destination.may_have_live_readers,
		...(destination.rewrite_window && {
			rewriteWindow: destination.rewrite_window,
		}),
		open:
			open === undefined
				? null
				: {
						...toEntry(open),
						id: open.id,
						state: open.state as LookupJsonOpenOperation["state"],
						admittedAt: new Date(open.admitted_at),
						...(typeof open.intended.selectedRemoteId === "string" && {
							selectedRemoteId: open.intended.selectedRemoteId,
						}),
					},
	};
}

/** Hold a person's exact selection with this one interrupted request. The
 * executor still reads the whole target before mapping the selected ID. */
export async function selectLookupJsonCreateInTransaction(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	operationId: string,
	remoteId: string,
	actorId: string,
): Promise<boolean> {
	const held = await readLookupJsonDestination(tx, key, {
		lock: true,
		includeRows: false,
	});
	if (
		held.open?.id !== operationId ||
		held.open.state !== "review" ||
		(held.open.kind !== "create-table" && held.open.kind !== "create-row")
	)
		return false;
	const updated = await tx
		.updateTable("lookup_json_operations")
		.set({
			intended: sql<string>`intended || jsonb_build_object(
				'selectedRemoteId', ${remoteId}::text,
				'selectedBy', ${actorId}::text,
				'selectedAt', current_timestamp
			)`,
		})
		.where("id", "=", operationId)
		.executeTakeFirst();
	return Number(updated.numUpdatedRows) === 1;
}

/** One view of the Project's JSON tables on this target. A workbook can
 * replace their identities even when the JSON resource can't carry the
 * proposed edit. A create under a new tag can also be in flight while the
 * ledger still names the old table. A rejected create alone owns nothing. */
export async function readLookupJsonDestinations(
	db: Db,
	target: {
		readonly projectId: string;
		readonly server: string;
		readonly domain: string;
	},
	workbook?: { tags: string[]; remoteIds: string[] },
) {
	let query = db
		.selectFrom("lookup_json_destinations as d")
		.leftJoin("lookup_json_operations as op", (join) =>
			join
				.onRef("op.project_id", "=", "d.project_id")
				.onRef("op.server", "=", "d.server")
				.onRef("op.domain", "=", "d.domain")
				.onRef("op.table_id", "=", "d.table_id")
				.on("op.state", "in", [...OPEN_STATES])
				.on("op.kind", "=", "create-table"),
		)
		.select([
			"d.table_id",
			"d.tag",
			"d.remote_table_id",
			sql<boolean>`d.retained_policy IS NOT NULL`.as("retained"),
			sql<string | null>`op.intended->>'tag'`.as("creating"),
		])
		.where("d.project_id", "=", target.projectId)
		.where("d.server", "=", target.server)
		.where("d.domain", "=", target.domain);
	if (workbook)
		query = query.where(sql<boolean>`(
			d.tag = ANY(${workbook.tags}::text[]) OR
			d.remote_table_id = ANY(${workbook.remoteIds}::text[]) OR
			op.intended->>'tag' = ANY(${workbook.tags}::text[])
		)`);
	const tableIds = new Set<string>();
	const retainedTableIds = new Set<string>();
	const tags = new Map<string, string>();
	const remoteIds = new Set<string>();
	const pending = new Set<string>();
	const creating = new Map<string, string>();
	for (const row of await query.execute()) {
		tableIds.add(row.table_id);
		if (row.creating !== null) {
			pending.add(row.creating);
			creating.set(row.table_id, row.creating);
		}
		if (row.remote_table_id === null) continue;
		if (row.retained) retainedTableIds.add(row.table_id);
		tags.set(row.tag, row.table_id);
		remoteIds.add(row.remote_table_id);
	}
	return {
		tableIds,
		retainedTableIds,
		workbookConflict(tableId: string, tag: string, remoteId?: string) {
			if (creating.get(tableId) === tag) return "interrupted";
			if (pending.has(tag)) return "pending";
			if (tags.get(tag) === tableId) return "original";
			if (tags.has(tag) || (remoteId && remoteIds.has(remoteId)))
				return "shared";
			return null;
		},
	};
}

/** The journal entry a planned operation is admitted as. */
export function lookupJsonJournalEntry(
	operation: LookupJsonOperation,
	digestOf: (operation: LookupJsonOperation) => string,
	definitionDigest: string,
	fixture?: { readonly count: number; readonly digest: string },
): LookupJsonJournalEntry {
	switch (operation.kind) {
		case "create-table":
			return {
				kind: "create-table",
				tag: operation.definition.tag,
				definitionDigest,
			};
		case "update-distribution":
			return operation;
		case "update-retained-attributes":
			return {
				kind: operation.kind,
				tag: operation.definition.tag,
				remoteId: operation.remoteId,
				beforeDigest: operation.beforeDigest,
				definitionDigest: lookupJsonDefinitionDigest(operation.definition),
			};
		case "update-table":
			if (!fixture && !operation.activateFixture)
				throw new Error("The staged lookup fixture is missing.");
			return {
				kind: "update-table",
				remoteId: operation.remoteId,
				tag: operation.definition.tag,
				definitionDigest,
				beforeDigest: operation.beforeDigest,
				fixture:
					operation.activateFixture ?? (fixture as NonNullable<typeof fixture>),
				...(operation.activateFixture && { activateFixture: true }),
				...(operation.retireItemAttributes && { retireItemAttributes: true }),
			};
		case "create-row":
			return {
				kind: "create-row",
				rowId: operation.novaRowId,
				sortKey: operation.row.sortKey,
				digest: digestOf(operation),
			};
		case "update-row":
			return {
				kind: "update-row",
				rowId: operation.novaRowId,
				remoteId: operation.remoteId,
				sortKey: operation.row.sortKey,
				digest: digestOf(operation),
				before: operation.before,
			};
		case "delete-row":
			return {
				kind: "delete-row",
				rowId: operation.novaRowId,
				remoteId: operation.remoteId,
				before: operation.before,
			};
	}
}

/** Set the current state the builder chose to overwrite as the next plan's
 * starting point. Match surviving rows only by the recorded HQ identity.
 * Newly found native rows get private journal identities for deletion. */
export async function reviseLookupJsonBaselineForDiscard(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	input: {
		expectedRevision: string;
		remoteTableId: string;
		rows: LookupJsonRemote["rows"] | null;
	},
) {
	const held = await readLookupJsonDestination(tx, key, { lock: true });
	if (
		held.ledger?.remoteTableId !== input.remoteTableId ||
		held.revision !== input.expectedRevision ||
		held.open ||
		held.pendingFixtureActivation ||
		held.rewriteWindow ||
		held.writeBatchBinding ||
		(input.rows &&
			new Set(input.rows.map((row) => row.id)).size !== input.rows.length)
	)
		return false;
	const identity = {
		project_id: key.projectId,
		server: key.server,
		domain: key.domain,
		table_id: key.tableId,
	};
	const localIds = new Map(
		held.ledger.rows.map((row) => [row.remoteId, row.novaRowId]),
	);
	/* A discard replaces the rows' values, never who CommCare HQ gives a
	 * surviving row to: its settled owner edges stay with its HQ id, or the
	 * next owner check would read every assignment as moved. */
	const ownerEdges = new Map(
		(
			await tx
				.selectFrom("lookup_json_destination_rows")
				.select(["remote_row_id", "retained_owner_edges"])
				.where((eb) => eb.and(identity))
				.where("retained_owner_edges", "is not", null)
				.execute()
		).map((row) => [
			row.remote_row_id,
			JSON.stringify(row.retained_owner_edges),
		]),
	);
	await tx
		.deleteFrom("lookup_json_destination_rows")
		.where((eb) => eb.and(identity))
		.execute();
	if (input.rows?.length)
		await tx
			.insertInto("lookup_json_destination_rows")
			.values(
				input.rows.map((row) => ({
					...identity,
					row_id: (localIds.get(row.id) ?? v7()) as LookupRowId,
					remote_row_id: row.id,
					sort_key: row.sortKey,
					digest: row.digest,
					retained_owner_edges: ownerEdges.get(row.id) ?? null,
				})),
			)
			.execute();
	await tx
		.updateTable("lookup_json_destinations")
		.set({
			...(input.rows === null && { remote_table_id: null }),
			revision: sql`revision + 1`,
			inventory_comparison: null,
			verified_publish_binding: null,
			updated_at: new Date(),
		})
		.where((eb) => eb.and(identity))
		.executeTakeFirstOrThrow();
	return true;
}

/** What an admitted operation found just before its request was sent. */
export type LookupJsonDispatch =
	/** Still this publisher's to send; its hold now counts from this moment. */
	| "sending"
	/** Its hold ended before the request was sent: it is settled as not
	 * applied here, and nothing is sent. */
	| "expired"
	/** Another publisher settled it meanwhile: send nothing. */
	| "settled";

/**
 * Restart an admitted operation's hold at the moment its request is sent.
 * A later publisher settles an unanswered request as not applied once its
 * hold has passed (`admitted_at` plus the hold), so the hold must count from
 * when the request left, not from when it was journaled: work between the two
 * (a native ownership read, say) would otherwise use up the time CommCare HQ
 * may still be finishing the request, and a request sent after its operation
 * was settled would land unrecorded. Once the hold from its last start has
 * passed, another publisher may already have read the operation as unable to
 * land, so it is settled as not applied here, in the same transaction, and
 * nothing is sent. The destination is locked first, as every settlement
 * locks it.
 */
export async function dispatchLookupJsonOperation(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	operationId: string,
	holdMs: number,
): Promise<LookupJsonDispatch> {
	const destination = await readLookupJsonDestination(tx, key, {
		lock: true,
		includeRows: false,
	});
	if (
		destination.open?.id !== operationId ||
		destination.open.state !== "admitted"
	)
		return "settled";
	const held = await tx
		.selectFrom("lookup_json_operations")
		.select(
			sql<boolean>`admitted_at + make_interval(secs => ${holdMs / 1000}) > now()`.as(
				"open",
			),
		)
		.where("id", "=", operationId)
		.executeTakeFirstOrThrow();
	if (!held.open) {
		await settleLookupJsonOperationInTransaction(tx, key, operationId, {
			kind: "not-applied",
		});
		return "expired";
	}
	await tx
		.updateTable("lookup_json_operations")
		.set({ admitted_at: sql`now()` })
		.where("id", "=", operationId)
		.execute();
	return "sending";
}

/**
 * Journal one operation as admitted, inside the caller's admission
 * transaction, after it has rechecked Nova's authority over the table.
 *
 * `stale` where the destination's revision is not the one the plan was made
 * over (another publisher wrote meanwhile), `busy` where another operation is
 * open. A create journals the destination itself, with no remote id yet.
 */
export async function journalLookupJsonOperation(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	input: {
		readonly expectedRevision: string | null;
		readonly appId: string;
		readonly actorUserId: string;
		readonly entry: LookupJsonJournalEntry;
		readonly writeBatchBinding?: string;
		readonly rewriteBinding?: string;
		readonly readerDigest?: string;
	},
): Promise<
	| { readonly kind: "window" }
	| { readonly kind: "journaled"; readonly operationId: string }
	| { readonly kind: "stale" }
	| { readonly kind: "busy" }
> {
	const { entry } = input;
	if (entry.kind === "create-table") {
		await tx
			.insertInto("lookup_json_destinations")
			.values({
				project_id: key.projectId,
				server: key.server,
				domain: key.domain,
				table_id: key.tableId,
				tag: entry.tag,
				remote_table_id: null,
				definition_digest: entry.definitionDigest,
				created_by: input.actorUserId,
			})
			.onConflict((conflict) =>
				conflict
					.columns(["project_id", "server", "domain", "table_id"])
					.doNothing(),
			)
			.execute();
	}
	const held = await readLookupJsonDestination(tx, key, {
		lock: true,
		includeRows: false,
	});
	if (held.revision === null) return { kind: "stale" };
	if (held.open !== null) return { kind: "busy" };
	if (
		entry.kind === "update-distribution" &&
		(held.retainedPolicy?.global !== entry.beforeGlobal ||
			held.ledger?.remoteTableId !== entry.remoteId ||
			held.ledger.tag !== entry.tag ||
			entry.isGlobal === entry.beforeGlobal)
	)
		return { kind: "stale" };
	if (
		held.retainedPolicy &&
		(entry.kind === "create-table" || entry.kind === "update-table")
	)
		return { kind: "stale" };
	if (
		entry.kind === "update-assignments" &&
		(!held.retainedPolicy?.assignmentEvidence ||
			held.retainedPolicy.ownerDigest !== entry.beforeDigest ||
			held.ledger?.remoteTableId !== entry.remoteId ||
			held.ledger.tag !== entry.tag)
	)
		return { kind: "stale" };
	if (
		entry.kind === "update-retained-attributes" &&
		(!held.retainedPolicy ||
			held.ledger?.remoteTableId !== entry.remoteId ||
			held.ledger.tag !== entry.tag ||
			held.ledger.definitionDigest !== entry.beforeDigest)
	)
		return { kind: "stale" };
	const window = held.rewriteWindow;
	const active = activeLookupJsonRewriteWindow(window, Date.now());
	const abandonWindow =
		entry.kind === "create-table" &&
		window !== undefined &&
		!active &&
		!window.interrupted &&
		window.revision === held.revision;
	if (
		(input.rewriteBinding !== undefined && !active) ||
		(window &&
			!abandonWindow &&
			(input.rewriteBinding !== window.binding ||
				input.readerDigest !== window.readerDigest ||
				input.actorUserId !== window.actorId ||
				held.ledger?.remoteTableId !== window.remoteTableId))
	)
		return { kind: "window" };
	const expected = input.expectedRevision;
	if (
		held.pendingFixtureActivation &&
		!held.pendingFixtureActivation.afterRowRewrite &&
		!(entry.kind === "update-table" && entry.activateFixture)
	)
		return { kind: "stale" };
	if (
		entry.kind === "update-table" &&
		entry.activateFixture &&
		(held.pendingFixtureActivation?.afterRowRewrite
			? entry.beforeDigest !== entry.definitionDigest
			: (held.pendingFixtureActivation?.creation?.emptyDigest ??
					held.pendingFixtureActivation?.digest) !== entry.fixture.digest ||
				held.pendingFixtureActivation?.count !== entry.fixture.count)
	)
		return { kind: "stale" };
	if (entry.kind === "create-table" && held.ledger !== null) {
		/* A create over a ledger is the table's new export tag: it goes there
		 * as a new table, planned over exactly this revision, and the ledger
		 * of the table under the old tag stands until the create is found. */
		if (held.ledger.tag === entry.tag || expected !== held.revision)
			return { kind: "stale" };
	} else if (entry.kind === "create-table") {
		/* A create over no ledger: the destination is new, or holds an
		 * earlier create that did not land, and no row. */
		if (expected !== null && expected !== held.revision)
			return { kind: "stale" };
		await tx
			.updateTable("lookup_json_destinations")
			.set({
				tag: entry.tag,
				definition_digest: entry.definitionDigest,
				updated_at: new Date(),
			})
			.where("project_id", "=", key.projectId)
			.where("server", "=", key.server)
			.where("domain", "=", key.domain)
			.where("table_id", "=", key.tableId)
			.execute();
	} else if (held.ledger === null || expected !== held.revision)
		return { kind: "stale" };
	if (
		input.writeBatchBinding !== undefined &&
		input.writeBatchBinding !== held.writeBatchBinding
	)
		return { kind: "stale" };
	if (
		input.writeBatchBinding === undefined &&
		held.writeBatchBinding !== undefined
	)
		await tx
			.updateTable("lookup_json_destinations")
			.set({ write_batch_binding: null })
			.where("project_id", "=", key.projectId)
			.where("server", "=", key.server)
			.where("domain", "=", key.domain)
			.where("table_id", "=", key.tableId)
			.execute();
	if (held.verifiedPublishBinding !== undefined)
		await tx
			.updateTable("lookup_json_destinations")
			.set({ verified_publish_binding: null })
			.where("project_id", "=", key.projectId)
			.where("server", "=", key.server)
			.where("domain", "=", key.domain)
			.where("table_id", "=", key.tableId)
			.execute();
	if (abandonWindow)
		await tx
			.updateTable("lookup_json_destinations")
			.set({ rewrite_window: null })
			.where("project_id", "=", key.projectId)
			.where("server", "=", key.server)
			.where("domain", "=", key.domain)
			.where("table_id", "=", key.tableId)
			.execute();
	if (held.retainedPolicy && !held.retainedPolicy.needsRestoreVerification) {
		await tx
			.updateTable("lookup_json_destinations")
			.set({
				retained_policy: JSON.stringify({
					...held.retainedPolicy,
					needsRestoreVerification: true,
				}),
			})
			.where("project_id", "=", key.projectId)
			.where("server", "=", key.server)
			.where("domain", "=", key.domain)
			.where("table_id", "=", key.tableId)
			.execute();
	}

	await sql`SELECT set_config('nova.lookup_rewrite_binding', ${input.rewriteBinding ?? ""}, true)`.execute(
		tx,
	);
	const inserted = await tx
		.insertInto("lookup_json_operations")
		.values({
			project_id: key.projectId,
			server: key.server,
			domain: key.domain,
			table_id: key.tableId,
			app_id: input.appId,
			actor_user_id: input.actorUserId,
			kind: entry.kind,
			row_id:
				entry.kind === "create-table" ||
				entry.kind === "update-table" ||
				entry.kind === "update-distribution" ||
				entry.kind === "update-retained-attributes" ||
				entry.kind === "update-assignments"
					? null
					: (entry.rowId as LookupRowId),
			remote_id:
				entry.kind === "update-row" ||
				entry.kind === "delete-row" ||
				entry.kind === "update-table" ||
				entry.kind === "update-distribution" ||
				entry.kind === "update-retained-attributes" ||
				entry.kind === "update-assignments"
					? entry.remoteId
					: null,
			intended: JSON.stringify(
				entry.kind === "create-table" || entry.kind === "update-table"
					? {
							tag: entry.tag,
							definitionDigest: entry.definitionDigest,
							...(entry.kind === "create-table" &&
								entry.creationWitness && {
									creationWitness: entry.creationWitness,
								}),
							...(entry.kind === "update-table" && {
								fixture: entry.fixture,
								...(entry.activateFixture && { activateFixture: true }),
								...(entry.retireItemAttributes && {
									retireItemAttributes: true,
								}),
							}),
						}
					: entry.kind === "update-retained-attributes"
						? { tag: entry.tag, definitionDigest: entry.definitionDigest }
						: entry.kind === "update-distribution"
							? { tag: entry.tag, isGlobal: entry.isGlobal }
							: entry.kind === "update-assignments"
								? {
										tag: entry.tag,
										ownerDigest: entry.ownerDigest,
										directoryDigest: entry.directoryDigest,
										nativeAssignmentDigest: entry.nativeAssignmentDigest,
									}
								: entry.kind === "delete-row"
									? {}
									: { sortKey: entry.sortKey, digest: entry.digest },
			),
			before:
				entry.kind === "update-row" || entry.kind === "delete-row"
					? JSON.stringify(entry.before)
					: entry.kind === "update-table" ||
							entry.kind === "update-retained-attributes"
						? JSON.stringify({ definitionDigest: entry.beforeDigest })
						: entry.kind === "update-distribution"
							? JSON.stringify({ isGlobal: entry.beforeGlobal })
							: entry.kind === "update-assignments"
								? JSON.stringify({
										ownerDigest: entry.beforeDigest,
										...(held.retainedPolicy?.needsRestoreVerification && {
											priorRestoreVerification: true,
										}),
									})
								: null,
			state: "admitted",
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return { kind: "journaled", operationId: inserted.id };
}

/**
 * Settle a journaled operation, and where CommCare HQ applied it, move the
 * ledger in the same transaction: a create records the id CommCare HQ gave
 * (`remoteId`) and, for a row, the rank it chose (`sortKey`); an update
 * records the row's new rank and content; a delete forgets the row. Every
 * applied write moves the destination's revision. `uncertain` and `review`
 * leave the operation open. Answers the destination's revision after.
 */
export async function settleLookupJsonOperationInTransaction(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	operationId: string,
	settlement: LookupJsonSettlement,
): Promise<string> {
	const held = await readLookupJsonDestination(tx, key, {
		lock: true,
		includeRows: false,
	});
	const open = held.open;
	if (held.revision === null || open === null || open.id !== operationId)
		throw new Error(
			"A lookup table's JSON operation was settled after another took its place.",
		);
	if (
		settlement.kind === "applied" &&
		open.selectedRemoteId !== undefined &&
		settlement.remoteId !== open.selectedRemoteId
	)
		throw new Error(
			"The selected CommCare HQ resource changed during verification.",
		);
	const now = new Date();
	if (settlement.kind === "assignment-acknowledged") {
		if (open.kind !== "update-assignments" || open.state !== "admitted")
			throw new Error(
				"The assignment acknowledgement lost its outbound journal.",
			);
		await tx
			.updateTable("lookup_json_operations")
			.set({ intended: sql`intended || '{"acknowledged":true}'::jsonb` })
			.where("id", "=", operationId)
			.executeTakeFirstOrThrow();
		return held.revision;
	}
	if (settlement.kind === "uncertain" || settlement.kind === "review") {
		await tx
			.updateTable("lookup_json_operations")
			.set({ state: settlement.kind })
			.where("id", "=", operationId)
			.execute();
		return held.revision;
	}
	if (settlement.kind === "not-applied") {
		if (
			settlement.heldSince !== undefined &&
			open.admittedAt.getTime() !== settlement.heldSince.getTime()
		)
			throw new LookupJsonHoldRestartedError();
		if (
			open.kind === "update-assignments" &&
			!open.priorRestoreVerification &&
			held.retainedPolicy?.needsRestoreVerification
		) {
			const { needsRestoreVerification: _, ...settled } = held.retainedPolicy;
			await tx
				.updateTable("lookup_json_destinations")
				.set({ retained_policy: JSON.stringify(settled) })
				.where("project_id", "=", key.projectId)
				.where("server", "=", key.server)
				.where("domain", "=", key.domain)
				.where("table_id", "=", key.tableId)
				.executeTakeFirstOrThrow();
		}
		await tx
			.updateTable("lookup_json_operations")
			.set({ state: "not-applied", settled_at: now })
			.where("id", "=", operationId)
			.execute();
		return held.revision;
	}
	const keyed = {
		project_id: key.projectId,
		server: key.server,
		domain: key.domain,
		table_id: key.tableId,
	};
	switch (open.kind) {
		case "create-table": {
			if (settlement.remoteId === undefined)
				throw new Error("An applied table create needs the table's id.");
			/* The destination is now the created table, under the create's tag
			 * and definition. Where it was the table's new export tag, the rows
			 * Nova mapped under the old one are left there as they are and
			 * forgotten here: Nova writes no more to that table. */
			await tx
				.deleteFrom("lookup_json_destination_rows")
				.where("project_id", "=", key.projectId)
				.where("server", "=", key.server)
				.where("domain", "=", key.domain)
				.where("table_id", "=", key.tableId)
				.execute();
			await tx
				.updateTable("lookup_json_destinations")
				.set({
					remote_table_id: settlement.remoteId,
					may_have_live_readers: false,
					rewrite_window: null,
					tag: open.tag,
					definition_digest: open.definitionDigest,
					pending_fixture_activation: open.creationWitness
						? JSON.stringify({
								count: 0,
								// A previous publisher understands only a same-definition
								// refresh. This digest makes it stop before one instead
								// of clearing the marker cleanup during rollout.
								digest: canonicalJsonDigest(open.creationWitness),
								creation: {
									attribute: open.creationWitness.attribute,
									emptyDigest: open.creationWitness.empty.digest,
								},
							})
						: null,
				})
				.where("project_id", "=", key.projectId)
				.where("server", "=", key.server)
				.where("domain", "=", key.domain)
				.where("table_id", "=", key.tableId)
				.execute();
			break;
		}
		case "update-distribution": {
			if (
				!held.retainedPolicy ||
				held.retainedPolicy.global !== open.beforeGlobal
			)
				throw new Error(
					"The lookup distribution update lost its retained policy.",
				);
			await tx
				.updateTable("lookup_json_destinations")
				.set({
					retained_policy: JSON.stringify({
						...held.retainedPolicy,
						global: open.isGlobal,
						needsRestoreVerification: true,
					}),
				})
				.where((eb) => eb.and(keyed))
				.where("remote_table_id", "=", open.remoteId)
				.executeTakeFirstOrThrow();
			break;
		}
		case "update-assignments":
			// The caller must attach the verified native owner edges under the
			// same lock before it can settle this workbook as applied.
			if (held.retainedPolicy?.ownerDigest !== open.ownerDigest)
				throw new Error(
					"The lookup assignment workbook has no verified receipt.",
				);
			break;
		case "update-retained-attributes": {
			const updated = await tx
				.updateTable("lookup_json_destinations")
				.set({ definition_digest: open.definitionDigest })
				.where((eb) => eb.and(keyed))
				.where("remote_table_id", "=", open.remoteId)
				.where("definition_digest", "=", open.beforeDigest)
				.executeTakeFirst();
			if (Number(updated.numUpdatedRows) !== 1)
				throw new Error(
					"The retained lookup definition changed before its update settled.",
				);
			break;
		}
		case "update-table": {
			const updated = await tx
				.updateTable("lookup_json_destinations")
				.set({
					definition_digest: open.definitionDigest,
					pending_fixture_activation: open.activateFixture
						? null
						: JSON.stringify({
								...open.fixture,
								...(open.retireItemAttributes && { afterRowRewrite: true }),
							}),
				})
				.where("project_id", "=", key.projectId)
				.where("server", "=", key.server)
				.where("domain", "=", key.domain)
				.where("table_id", "=", key.tableId)
				.where("remote_table_id", "=", open.remoteId)
				.where("definition_digest", "=", open.beforeDigest)
				.executeTakeFirst();
			if (Number(updated.numUpdatedRows) !== 1)
				throw new Error(
					"An applied lookup definition write names a destination the ledger lost.",
				);
			break;
		}
		case "create-row": {
			if (settlement.remoteId === undefined || settlement.sortKey === undefined)
				throw new Error("An applied row create needs the row's id and rank.");
			await tx
				.insertInto("lookup_json_destination_rows")
				.values({
					...keyed,
					row_id: open.rowId as LookupRowId,
					remote_row_id: settlement.remoteId,
					sort_key: settlement.sortKey,
					digest: open.digest,
				})
				.execute();
			break;
		}
		case "update-row": {
			const updated = await tx
				.updateTable("lookup_json_destination_rows")
				.set({ sort_key: open.sortKey, digest: open.digest })
				.where("project_id", "=", key.projectId)
				.where("server", "=", key.server)
				.where("domain", "=", key.domain)
				.where("table_id", "=", key.tableId)
				.where("row_id", "=", open.rowId as LookupRowId)
				.where("remote_row_id", "=", open.remoteId)
				.executeTakeFirst();
			if (Number(updated.numUpdatedRows) !== 1)
				throw new Error("An applied row update names a row the ledger lost.");
			break;
		}
		case "delete-row": {
			await tx
				.deleteFrom("lookup_json_destination_rows")
				.where("project_id", "=", key.projectId)
				.where("server", "=", key.server)
				.where("domain", "=", key.domain)
				.where("table_id", "=", key.tableId)
				.where("row_id", "=", open.rowId as LookupRowId)
				.where("remote_row_id", "=", open.remoteId)
				.execute();
			break;
		}
	}
	const moved = await tx
		.updateTable("lookup_json_destinations")
		.set({
			revision: sql`revision + 1`,
			updated_at: now,
			inventory_comparison: null,
			verified_publish_binding: null,
		})
		.where("project_id", "=", key.projectId)
		.where("server", "=", key.server)
		.where("domain", "=", key.domain)
		.where("table_id", "=", key.tableId)
		.returning("revision")
		.executeTakeFirstOrThrow();
	await tx
		.updateTable("lookup_json_operations")
		.set({
			state: "applied",
			settled_at: now,
			result_remote_id: settlement.remoteId ?? null,
		})
		.where("id", "=", operationId)
		.execute();
	return String(moved.revision);
}
