import { lookupHqFieldDeclarations } from "@/lib/commcare/lookup/declarations";
import "server-only";

/**
 * One publish of one lookup table through CommCare HQ's JSON resources: read
 * what CommCare HQ holds, plan the writes (`lookupJsonPlan.ts`), and send
 * them one request at a time, each journaled before it goes and settled when
 * its outcome is known (`lookupJsonLedger.ts`).
 *
 * Every request is admitted on its own (`LookupJsonJournal.admit`): the
 * admission takes the Project's lookup fence, rechecks that the publisher may
 * still write this table to this project space, and journals the operation,
 * all in one transaction. CommCare HQ checks no lookup permission on these
 * resources (`fixtures/resources/v0_1.py` overrides `obj_*` without calling
 * the resource's authorization), so that recheck is the only thing standing
 * between a person who lost the table and a write over it.
 *
 * Nothing is retried blind. A request whose outcome is unknown is settled by
 * reading the exact resource it named: a row update or delete by its id, a
 * table or row create by its exact ID when a person has selected the
 * unacknowledged resource from the current inventory. A
 * read that finds the intended result advances the ledger; one that finds the
 * state before the request, once the request can no longer land
 * (`holdMs`), lets it be sent again; anything else stops for a person. An
 * unacknowledged row create that left a row Nova cannot name is never
 * adopted by its values.
 */

import { randomUUID } from "node:crypto";
import { HQ_LOOKUP_DETAIL_MAX_BYTES } from "@/lib/commcare/hq/bounds";
import { withHqRequestDeadline } from "@/lib/commcare/hq/deadline";
import type {
	CommCareApiError,
	CommCareCredentials,
} from "@/lib/commcare/hq/http";
import { lookupJsonFixtureWitness } from "@/lib/commcare/hq/lookupCoverage";
import {
	checkHqLookupJsonWrite,
	createHqLookupRowJson,
	createHqLookupTableJson,
	deleteHqLookupRowJson,
	HQ_LOOKUP_JSON_WRITE_DEADLINE_MS,
	type HqLookupJsonDefinition,
	type HqLookupJsonRow,
	type HqLookupJsonWrite,
	updateHqLookupMetadata,
	updateHqLookupRowJson,
	updateHqLookupTableJson,
} from "@/lib/commcare/hq/lookupJson";
import {
	lookupDeviceWitness,
	readGlobalLookupRestoreWitness,
	type WorkerLookupRow,
} from "@/lib/commcare/hq/lookupRestore";
import {
	inspectSelectedHqRowAt,
	readHqLookupInventoryCount,
	readSelectedLookupDetails,
	streamHqLookupTable,
	verifyHqLookupDefinition,
} from "@/lib/commcare/hq/lookupSource";
import {
	type HqFixtureRow,
	type HqLookupTable,
	listHqLookupTables,
} from "@/lib/commcare/hq/lookupTables";
import { giveBackHeld } from "@/lib/commcare/hq/memoryMeter";
import { HQ_LIST_MOVED } from "@/lib/commcare/hq/readCollection";
import { assignmentWorkbookNeedsDistinctRanks } from "@/lib/commcare/lookup/assignmentWorkbook";
import { log } from "@/lib/logger";
import { LookupError } from "@/lib/lookup/errors";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { ABSENT_RESOURCE_DIGEST } from "./hqResourceBaseline";
import type {
	LookupJsonComparison,
	LookupJsonDestination,
	LookupJsonDispatch,
	LookupJsonJournalEntry,
	LookupJsonOpenOperation,
	LookupJsonRewriteRequest,
	LookupJsonSettlement,
} from "./lookupJsonLedger";
import {
	activeLookupJsonRewriteWindow,
	LookupJsonHoldRestartedError,
	lookupJsonJournalEntry,
} from "./lookupJsonLedger";
import {
	type HqLookupJsonContent,
	isAdditiveLookupJsonDefinition,
	type LookupJsonLedgerRow,
	type LookupJsonLocalRow,
	type LookupJsonOperation,
	type LookupJsonRemote,
	type LookupJsonReviewReason,
	lookupJsonDefinitionDigest,
	lookupJsonLocalRowDigest,
	lookupJsonRowComesBefore,
	lookupJsonRowDigest,
	maintainsLookupFieldDeclarations,
	planLookupJsonPublish,
	remoteMatchesLedger,
} from "./lookupJsonPlan";

/** One row of CommCare HQ's table, by its id, rank and content digest. */
export interface LookupJsonRemoteRow {
	readonly id: string;
	readonly sortKey: number;
	readonly digest: string;
}

/** CommCare HQ, as the executor reads and writes it. Production: `hqLookupJsonPort`. */
type LookupJsonWriteResult<T> =
	| HqLookupJsonWrite<T>
	| { readonly kind: "rewrite-window-ended" };

export interface LookupJsonHq {
	/** Production's scoped inventory and native change witness. */
	readonly inventory?: {
		verifyDefinition(table: HqLookupTable): Promise<null | CommCareApiError>;
		count(table: HqLookupTable): Promise<{ count: number } | CommCareApiError>;
		rowAt?(
			table: HqLookupTable,
			position: { ordinal: number; total: number },
		): Promise<LookupJsonRemoteRow | CommCareApiError>;
	};
	listTables(): Promise<readonly HqLookupTable[] | CommCareApiError>;
	/** Every row of `table`, each read whole, in CommCare HQ's order. */
	readRows(
		table: HqLookupTable,
		knownRowCount?: number,
	): Promise<readonly LookupJsonRemoteRow[] | CommCareApiError>;
	readRow(
		table: HqLookupTable,
		id: string,
	): Promise<LookupJsonRemoteRow | "missing" | CommCareApiError>;
	createTable(
		definition: HqLookupJsonDefinition,
		writeBefore?: number,
	): Promise<LookupJsonWriteResult<true>>;
	readFixture?(
		table: HqLookupTable,
		itemAttributes?: readonly string[],
	): Promise<
		| { count: number; digest: string; indexedFields: readonly string[] }
		| CommCareApiError
	>;
	updateDefinition?(
		tableId: string,
		definition: HqLookupJsonDefinition,
		writeBefore?: number,
	): Promise<LookupJsonWriteResult<true>>;
	updateDistribution?(
		tableId: string,
		tag: string,
		isGlobal: boolean,
		writeBefore?: number,
	): Promise<LookupJsonWriteResult<true>>;
	updateRetainedAttributes?(
		tableId: string,
		definition: HqLookupJsonDefinition,
		writeBefore?: number,
	): Promise<LookupJsonWriteResult<true>>;
	createRow(
		tableId: string,
		row: HqLookupJsonRow,
		writeBefore?: number,
	): Promise<
		LookupJsonWriteResult<{ readonly id: string; readonly sortKey: number }>
	>;
	updateRow(
		tableId: string,
		rowId: string,
		row: HqLookupJsonRow,
		writeBefore?: number,
	): Promise<LookupJsonWriteResult<true>>;
	deleteRow(
		rowId: string,
		writeBefore?: number,
	): Promise<LookupJsonWriteResult<true>>;
}

/** Why an admission sent nothing. */
export type LookupJsonAdmissionRefusal =
	/** The table was handed back to CommCare HQ on this project space. */
	| "handed-back"
	| "rewrite-window"
	/** The table, its rows or the publisher's standing changed since the plan. */
	| "changed";

/** The destination's journal, behind the admission that rechecks Nova's authority. */
export interface LookupJsonJournal {
	read(): Promise<LookupJsonDestination>;
	/**
	 * In one transaction: take the Project's lookup fence, recheck the
	 * publisher's authority over this table and project space, and journal
	 * `entry` over the ledger at `expectedRevision`.
	 */
	admit(
		entry: LookupJsonJournalEntry,
		expectedRevision: string | null,
		writeBatchBinding?: string,
		rewriteBinding?: string,
	): Promise<
		| {
				readonly kind: "admitted";
				readonly operationId: string;
				readonly writeIds: readonly string[];
		  }
		| { readonly kind: "stale" }
		| { readonly kind: "busy" }
		| { readonly kind: "refused"; readonly reason: LookupJsonAdmissionRefusal }
	>;
	/**
	 * Just before an admitted operation's request is sent, and while a long
	 * read prepares it (`readWhileHeld`): start its hold again from now, or
	 * say why it must not be sent
	 * (`lookupJsonLedger.ts::dispatchLookupJsonOperation`).
	 */
	dispatch(
		operationId: string,
		writeIds: readonly string[],
	): Promise<LookupJsonDispatch>;
	/** Settle an operation, its remote writes with it. Answers the destination's revision. */
	settle(
		operationId: string,
		settlement: LookupJsonSettlement,
		writes: {
			readonly writeIds: readonly string[];
			readonly answered: boolean;
		},
	): Promise<string>;
}

/** Why a publish of the table stopped before CommCare HQ held it as Nova does. */
export type LookupJsonStop =
	| { readonly kind: "review"; readonly reason: LookupJsonReviewReason }
	/** CommCare HQ refused a request before it could write. */
	| { readonly kind: "refused"; readonly error: CommCareApiError }
	/** A request's outcome is still unknown; it may yet land. */
	| { readonly kind: "unknown-outcome" }
	/** A request's outcome read as neither before nor after: a person must look. */
	| { readonly kind: "unexpected-outcome" }
	| { readonly kind: "assignment-receipt" }
	/** A row create left a row Nova cannot name. */
	| { readonly kind: "unnamed-row" }
	/** A table create received no acknowledgement from CommCare HQ. */
	| { readonly kind: "unnamed-table" }
	| { readonly kind: "read-failed"; readonly error: CommCareApiError }
	/** Another publish of this table is writing. */
	| { readonly kind: "busy" }
	| { readonly kind: "checkpoint" }
	/** The plan needs a window a person starts on Project data. `replaced`
	 * where the publisher's own running window covered another plan and
	 * ended so they can start one for this plan, with what differed: the
	 * table, the apps reading it, or neither (the window was started for
	 * another publish of the same update). */
	| {
			readonly kind: "rewrite-window";
			readonly replaced?: "changed" | "readers" | "another-publish";
	  }
	/** Another person's window over this table is running. */
	| { readonly kind: "rewrite-window-held" }
	| { readonly kind: "admission"; readonly reason: LookupJsonAdmissionRefusal }
	/** The table CommCare HQ holds after the writes is not the ledger's. */
	| { readonly kind: "not-verified" };

export type LookupJsonPublishResult =
	| {
			readonly kind: "published";
			readonly remoteTableId: string;
			/** Requests this call sent: zero for a table CommCare HQ already held as Nova does. */
			readonly writes: number;
	  }
	| {
			readonly kind: "stopped";
			readonly stop: LookupJsonStop;
			readonly remoteTableId: string | null;
			readonly writes: number;
	  };

export interface LookupJsonPublishInput {
	readonly hq: LookupJsonHq;
	readonly journal: LookupJsonJournal;
	readonly definition: HqLookupJsonDefinition;
	/** Every row of Nova's table, in Nova's order. */
	readonly rows: readonly LookupJsonLocalRow[];
	readonly fixtureWitness?: { readonly count: number; readonly digest: string };
	readonly retained?: {
		readonly global: boolean;
		readonly desiredGlobal?: boolean;
		checkBeforeWrites?(): Promise<void>;
		readonly assignmentDigest?: string;
		readonly assignmentRows?: ReadonlySet<string>;
		updateAssignments?(
			table: HqLookupTable,
			destination: LookupJsonDestination,
			verifyInventory: () => Promise<LookupJsonStop | null>,
			bindings: { batch?: string; rewrite?: string },
		): Promise<{ writes: number; stop: LookupJsonStop | null }>;
		resumeAssignments?(
			table: HqLookupTable,
			destination: LookupJsonDestination,
			verifyInventory: () => Promise<LookupJsonStop | null>,
		): Promise<LookupJsonStop | null>;
		verifyPriorOwnership?(table: HqLookupTable): Promise<LookupJsonStop | null>;
		verify(
			table: HqLookupTable,
			revision: string,
		): Promise<LookupJsonStop | null>;
	};
	/** How long after its admission a request can no longer land. */
	readonly holdMs: number;
	readonly now?: () => number;
	readonly discard?: {
		readonly digest: string;
		readonly remoteTableId: string;
		accept(
			revision: string,
			rows: LookupJsonRemote["rows"] | null,
		): Promise<boolean>;
	};
	/** Paged publishes yield only between settled operations. */
	readonly writeBudget?: { readonly requests: number; readonly until: number };
	/** A checked prefix survives an interrupted request, bound to the exact plan. */
	readonly comparison?: {
		readonly binding: string;
		readonly until: number;
		save(comparison: LookupJsonComparison): Promise<boolean>;
		confirm(
			comparison: LookupJsonComparison,
			openId: string | null,
		): Promise<boolean>;
		discard(comparison: LookupJsonComparison): Promise<void>;
	};
	/** Keep the initial complete comparison across our own acknowledged
	 * writes. A different plan must observe the whole table again. */
	readonly writeBatch?: {
		readonly binding: string;
		begin(revision: string): Promise<boolean>;
		end(revision: string): Promise<boolean>;
		/** Only multi-table continuations retain completed resource checks. */
		finish?(revision: string): Promise<boolean>;
	};
	readonly rewriteWindow?: {
		readonly binding: string;
		request(
			revision: string,
			remoteTableId: string,
			changesExistingColumns: boolean,
		): Promise<LookupJsonRewriteRequest>;
	};
}

/** How many times a plan is made again because another publisher moved the ledger. */
const REPLANS = 3;

function definitionOf(table: HqLookupTable): HqLookupJsonDefinition {
	return {
		tag: table.tag,
		fields: lookupHqFieldDeclarations(table),
		itemAttributes: table.itemAttributes,
	};
}

/** Verify the named candidate's own identity and content for the review.
 * The publisher still checks the enclosing inventory before taking it over. */
export async function inspectLookupJsonCreateChoice(
	hq: LookupJsonHq,
	destination: LookupJsonDestination,
	selectedId?: string,
) {
	const { open, ledger } = destination;
	if (open?.state !== "review") return null;
	const tables = await hq.listTables();
	if ("success" in tables) return null;
	if (open.kind === "create-table") {
		const matches = tables.filter((entry) => entry.tag === open.tag);
		const [table] = matches;
		if (
			matches.length !== 1 ||
			!table?.isGlobal ||
			(selectedId !== undefined && table.id !== selectedId) ||
			lookupJsonDefinitionDigest(definitionOf(table)) !== open.definitionDigest
		)
			return null;
		if (hq.inventory) {
			const count = await hq.inventory.count(table);
			if ("success" in count || count.count !== 0) return null;
		} else {
			const rows = await hq.readRows(table, 0);
			if ("success" in rows || rows.length !== 0) return null;
		}
		const fixture = await hq.readFixture?.(table);
		if (
			!fixture ||
			"success" in fixture ||
			fixture.count !== 0 ||
			fixture.indexedFields.length > 0
		)
			return null;
		return { remoteId: table.id, tag: table.tag, kind: "table" } as const;
	}
	if (open.kind !== "create-row" || !ledger) return null;
	const table = tables.find((entry) => entry.id === ledger.remoteTableId);
	if (
		!table ||
		table.isGlobal !== (destination.retainedPolicy?.global ?? true) ||
		lookupJsonDefinitionDigest(definitionOf(table)) !== ledger.definitionDigest
	)
		return null;
	const known = new Set(ledger.rows.map((entry) => entry.remoteId));
	const total = ledger.rows.length + 1;
	if (hq.inventory) {
		const count = await hq.inventory.count(table);
		if ("success" in count || count.count !== total) return null;
	}
	let remoteId = selectedId;
	if (remoteId === undefined && hq.inventory?.rowAt) {
		const candidate = await hq.inventory.rowAt(table, {
			ordinal: total - 1,
			total,
		});
		if ("success" in candidate) return null;
		remoteId = candidate.id;
	} else if (
		remoteId === undefined &&
		ledger.rows.length <= RESUMABLE_INVENTORY_ROWS
	) {
		const rows = await hq.readRows(table, ledger.rows.length);
		if ("success" in rows) return null;
		const candidates = rows.filter((row) => !known.has(row.id));
		if (candidates.length !== 1) return null;
		remoteId = candidates[0].id;
	}
	if (remoteId === undefined || known.has(remoteId)) return null;
	const row = await hq.readRow(table, remoteId);
	const last = ledger.rows.at(-1);
	if (
		row === "missing" ||
		"success" in row ||
		row.id !== remoteId ||
		row.digest !== open.digest ||
		row.sortKey !== (last === undefined ? 0 : last.sortKey + 1)
	)
		return null;
	return {
		remoteId,
		tag: table.tag,
		kind: "row",
		sortKey: row.sortKey,
	} as const;
}

/** Check the destination's definition before either publisher can start writing. */
/** Let preflight describe current native rows of an adopted ordinary table.
 * The writer still makes its own exact observation after preflight. */
export async function readAdoptedLookupJsonRows(
	creds: CommCareCredentials,
	domain: string,
	table: HqLookupTable,
	knownRows: number,
) {
	if (knownRows > 1_000) return undefined;
	return hqLookupJsonPort(creds, domain, knownRows).readRows(table, knownRows);
}

export async function checkLookupJsonDefinitionForWrite(
	creds: CommCareCredentials,
	domain: string,
	held: HqLookupTable,
	destination: LookupJsonDestination,
	desired: HqLookupJsonDefinition,
): Promise<"ready" | "changed" | "unsupported" | "unavailable"> {
	const { ledger, open, retainedPolicy } = destination;
	if (
		!ledger ||
		(held.isGlobal !== (retainedPolicy?.global ?? true) &&
			!(
				open?.kind === "update-distribution" && held.isGlobal === open.isGlobal
			)) ||
		held.id !== ledger.remoteTableId
	)
		return "changed";
	const shape = definitionOf(held);
	const digest = lookupJsonDefinitionDigest(shape);
	if (
		(open?.kind === "update-table" ||
			open?.kind === "update-retained-attributes") &&
		open.remoteId === held.id &&
		(digest === open.beforeDigest || digest === open.definitionDigest)
	)
		return "ready";
	if (digest !== ledger.definitionDigest) return "changed";
	if (digest === lookupJsonDefinitionDigest(desired)) return "ready";
	if (retainedPolicy)
		return maintainsLookupFieldDeclarations(shape, desired)
			? "ready"
			: "unsupported";
	if (shape.tag !== desired.tag) return "unsupported";
	const native = await readGlobalLookupRestoreWitness(creds, domain, held, {
		binding: canonicalJsonDigest(["lookup-json-schema", held.id]),
	});
	if ("success" in native) return "unavailable";
	return native.indexedFields.length === 0 ? "ready" : "unsupported";
}

function stopped(
	stop: LookupJsonStop,
	remoteTableId: string | null,
	writes: number,
): LookupJsonPublishResult {
	return { kind: "stopped", stop, remoteTableId, writes };
}

/** What became of an admitted request while a read ran before its send. */
export type HeldRead<T> =
	| { readonly kind: "held"; readonly value: T }
	/** Another publisher settled the request, or its hold passed between two
	 * renewals and it was settled as not sent: nothing may be sent. */
	| {
			readonly kind: "lost";
			readonly dispatch: Exclude<LookupJsonDispatch, "sending">;
	  };

/**
 * Run a read that sits between an admission and its request's send (a
 * native ownership restore, which CommCare HQ may take many minutes to
 * answer) while the request keeps its hold. Every third of the hold the
 * request's hold starts again (`journal.dispatch`), so a later publisher, a
 * hand-back or a Project move reads it as on its way for as long as its
 * publisher is still preparing it, and as unable to land within one hold
 * of the publisher stopping. Where the request was lost meanwhile, a read
 * that failed changes nothing: no request goes either way, and the stop
 * says why.
 */
export async function readWhileHeld<T>(
	journal: Pick<LookupJsonJournal, "dispatch">,
	admission: {
		readonly operationId: string;
		readonly writeIds: readonly string[];
	},
	holdMs: number,
	read: () => Promise<T>,
): Promise<HeldRead<T>> {
	let lost: Exclude<LookupJsonDispatch, "sending"> | undefined;
	let renewalFailure: { readonly error: unknown } | undefined;
	let renewing = Promise.resolve();
	const timer = setInterval(
		() => {
			renewing = renewing.then(async () => {
				if (lost || renewalFailure) return;
				try {
					const answer = await journal.dispatch(
						admission.operationId,
						admission.writeIds,
					);
					if (answer !== "sending") lost = answer;
				} catch (error) {
					renewalFailure = { error };
				}
			});
		},
		Math.max(1, Math.floor(holdMs / 3)),
	);
	let outcome: { readonly value: T } | { readonly error: unknown };
	try {
		outcome = { value: await read() };
	} catch (error) {
		outcome = { error };
	} finally {
		clearInterval(timer);
		await renewing;
	}
	if (lost) return { kind: "lost", dispatch: lost };
	if ("error" in outcome) throw outcome.error;
	if (renewalFailure) throw renewalFailure.error;
	return { kind: "held", value: outcome.value };
}

const INVENTORY_DETAIL_BATCH = 32;
// Below one ordinary HQ page the established whole-inventory observation
// can finish within a request and needs no restore credential.
const RESUMABLE_INVENTORY_ROWS = 1_000;
type InventoryComparison =
	| { readonly kind: "matched"; readonly rows: readonly LookupJsonRemoteRow[] }
	| { readonly kind: "stopped"; readonly stop: LookupJsonStop };

/** The same ordered ID, rank and content comparison as a full read. Progress
 * holds the expected UUIDs, ranks and content on each of two independent
 * observations. HQ's restore delta does not cover every inventory change. */
async function compareInventory(
	input: LookupJsonPublishInput,
	destination: LookupJsonDestination,
	table: HqLookupTable,
): Promise<InventoryComparison> {
	const { hq, comparison } = input;
	const expected = destination.ledger?.rows ?? [];
	const binding = canonicalJsonDigest([
		comparison?.binding,
		table.id,
		definitionOf(table),
		destination.open?.id ?? null,
		destination.open?.selectedRemoteId ?? null,
		expected.length,
	]);
	const previous = destination.comparison;
	const resumed =
		previous?.revision === destination.revision && previous?.binding === binding
			? previous
			: undefined;
	if (
		!resumed &&
		(!hq.inventory ||
			!comparison ||
			!destination.revision ||
			expected.length <= RESUMABLE_INVENTORY_ROWS)
	) {
		const rows = await hq.readRows(table, expected.length);
		if (!("success" in rows)) return { kind: "matched", rows };
		// Explicit empty occurrence lists are valid in the rich detail API
		// and in a worker's fixture. HQ's ordinary inventory may 500 while
		// serializing them. A scoped count plus the known distinct details
		// can still prove every row without using that serializer.
		if (
			!hq.inventory ||
			!comparison ||
			!destination.revision ||
			(rows.status !== 429 &&
				rows.cause !== "timeout" &&
				(rows.status < 500 ||
					(rows.cause !== undefined && rows.cause !== "too-large")))
		)
			return { kind: "stopped", stop: { kind: "read-failed", error: rows } };
	}
	if (!hq.inventory || !comparison || !destination.revision)
		throw new Error("A resumed inventory comparison lost its scoped reader.");
	const failure = (error: CommCareApiError): InventoryComparison => ({
		kind: "stopped",
		stop:
			error.cause === "moved"
				? { kind: "review", reason: "rows-changed" }
				: { kind: "read-failed", error },
	});
	let progress: LookupJsonComparison = resumed ?? {
		binding,
		revision: destination.revision,
		offset: 0,
	};
	// Rich detail proves exact ID, rank and value. There must also be
	// exactly that many distinct rows in the scoped fixture inventory.
	const required = expected.length * 2;
	if (new Set(expected.map((row) => row.remoteId)).size !== expected.length)
		return failure(HQ_LIST_MOVED);
	const checkCount = async () => {
		const count = await hq.inventory?.count(table);
		if (count === undefined) return HQ_LIST_MOVED;
		if ("success" in count) return count;
		return count.count === expected.length ? null : HQ_LIST_MOVED;
	};
	const initialCount = await checkCount();
	if (initialCount) {
		if (initialCount.cause === "moved") await comparison.discard(progress);
		return failure(initialCount);
	}
	const now = input.now ?? Date.now;
	let lastSaved = progress;
	const save = async (checked: number) => {
		const next = { ...progress, offset: checked };
		if (next.offset < required) {
			if (!(await comparison.save(next))) return false;
			lastSaved = next;
		}
		progress = next;
		return true;
	};
	while (progress.offset < required && now() < comparison.until) {
		const index = progress.offset % expected.length;
		const first = progress.offset - index;

		const limit = Math.min(index + INVENTORY_DETAIL_BATCH, expected.length);
		let checked = index;
		for (; checked < limit && now() < comparison.until; checked++) {
			const held = expected[checked];
			const current = await hq.readRow(table, held.remoteId);
			if (
				current === "missing" ||
				(!("success" in current) &&
					(current.digest !== held.digest || current.sortKey !== held.sortKey))
			) {
				await comparison.discard(progress);
				return failure(HQ_LIST_MOVED);
			}
			if ("success" in current) {
				if (current.cause === "moved") await comparison.discard(progress);
				else if (checked > index) await save(first + checked);
				return failure(current);
			}
		}
		if (checked === index || !(await save(first + checked)))
			return { kind: "stopped", stop: { kind: "checkpoint" } };
	}
	if (progress.offset < required)
		return { kind: "stopped", stop: { kind: "checkpoint" } };
	// Recheck the exact definition, including existence, before
	// using the complete inventory as a publish baseline or final receipt.
	const definition = await hq.inventory.verifyDefinition(table);
	if (definition) return failure(definition);
	const finalCount = await checkCount();
	if (finalCount) {
		if (finalCount.cause === "moved") await comparison.discard(lastSaved);
		return failure(finalCount);
	}
	if (!(await comparison.confirm(lastSaved, destination.open?.id ?? null)))
		return { kind: "stopped", stop: { kind: "checkpoint" } };
	return { kind: "matched", rows: remoteLedgerRows(expected) };
}

function remoteLedgerRows(
	rows: readonly LookupJsonLedgerRow[],
): LookupJsonRemoteRow[] {
	return rows.map((row) => ({
		id: row.remoteId,
		sortKey: row.sortKey,
		digest: row.digest,
	}));
}

function fixtureMatches(
	observed: { count: number; digest: string; indexedFields: readonly string[] },
	expected: { count: number; digest: string },
): boolean {
	return (
		observed.indexedFields.length === 0 &&
		observed.count === expected.count &&
		observed.digest === expected.digest
	);
}

function inlineFixtureWitness(input: LookupJsonPublishInput) {
	const witness = lookupJsonFixtureWitness(input.definition);
	for (const row of input.rows) {
		if (!("content" in row)) return undefined;
		witness.observe(row.content);
	}
	return witness.finish();
}

/**
 * Observe an already completed table without opening another write. The
 * write phase can advance independently of this pass across continuations.
 */
export async function verifyLookupJsonHandoff(
	input: LookupJsonPublishInput,
	workBinding: string,
): Promise<LookupJsonPublishResult> {
	const { hq, journal, definition, rows, writeBatch } = input;
	const destination = await journal.read();
	const held = destination.ledger;
	const id = held?.remoteTableId ?? null;
	if (
		destination.open ||
		destination.pendingFixtureActivation ||
		destination.revision === null ||
		!held ||
		destination.verifiedPublishBinding !== workBinding
	)
		return stopped({ kind: "checkpoint" }, id, 0);
	const tables = await hq.listTables();
	if ("success" in tables)
		return stopped({ kind: "read-failed", error: tables }, id, 0);
	const table = tables.find(({ id }) => id === held.remoteTableId);
	if (
		!table ||
		table.isGlobal !==
			(destination.retainedPolicy?.global ?? input.retained?.global ?? true) ||
		lookupJsonDefinitionDigest(definitionOf(table)) !== held.definitionDigest
	)
		return stopped({ kind: "review", reason: "definition-changed" }, id, 0);
	const observed = await compareInventory(input, destination, table);
	if (observed.kind === "stopped") return stopped(observed.stop, id, 0);
	const plan = planLookupJsonPublish({
		definition,
		rows,
		ledger: held,
		retainedGlobal:
			destination.retainedPolicy?.global ?? input.retained?.global,
		remote: {
			id: table.id,
			tag: table.tag,
			isGlobal: table.isGlobal,
			definitionDigest: lookupJsonDefinitionDigest(definitionOf(table)),
			rows: observed.rows,
		},
	});
	if (plan.kind === "review")
		return stopped({ kind: "review", reason: plan.reason }, id, 0);
	if (plan.operations.length) return stopped({ kind: "not-verified" }, id, 0);

	if (input.retained) {
		const stop = await input.retained.verify(table, destination.revision);
		if (stop) return stopped(stop, id, 0);
	} else {
		const fixture = await hq.readFixture?.(table);
		if (fixture && !("success" in fixture)) {
			const expected = input.fixtureWitness ?? inlineFixtureWitness(input);
			if (
				fixture.indexedFields.length ||
				(expected && !fixtureMatches(fixture, expected))
			)
				return stopped({ kind: "not-verified" }, id, 0);
		}
	}
	if (!(await writeBatch?.finish?.(destination.revision)))
		return stopped(
			(await heldByAnotherWindow(input, destination.revision))
				? { kind: "rewrite-window-held" }
				: { kind: "checkpoint" },
			id,
			0,
		);
	return { kind: "published", remoteTableId: table.id, writes: 0 };
}

/** Whether a receipt over the verified ledger was refused only because
 * another person's window over the table is running: the ledger did not
 * move and nothing else is pending, so a replan would meet it again. */
async function heldByAnotherWindow(
	input: LookupJsonPublishInput,
	revision: string,
): Promise<boolean> {
	const after = await input.journal.read();
	return (
		after.revision === revision &&
		after.open === null &&
		!after.pendingFixtureActivation &&
		activeLookupJsonRewriteWindow(
			after.rewriteWindow,
			(input.now ?? Date.now)(),
		) &&
		after.rewriteWindow?.binding !== input.rewriteWindow?.binding
	);
}

/** Make CommCare HQ's table the one Nova holds, or say exactly why not. */
export async function publishLookupTableJson(
	input: LookupJsonPublishInput,
): Promise<LookupJsonPublishResult> {
	const { hq, journal, definition, rows, writeBatch } = input;
	const now = input.now ?? Date.now;
	const definitionDigest = lookupJsonDefinitionDigest(definition);
	let writes = 0;
	let remoteTableId: string | null = null;

	/* The ledger this publish writes over: none where Nova's table has a new
	 * export tag since, which goes there as a new table and leaves the one
	 * under the old tag as it is. */
	const ledgerOf = (destination: LookupJsonDestination) =>
		destination.ledger?.tag === definition.tag ? destination.ledger : null;

	for (let attempt = 0; attempt <= REPLANS; attempt++) {
		let destination = await journal.read();
		remoteTableId = ledgerOf(destination)?.remoteTableId ?? null;
		if (destination.retainedPolicy && !input.retained)
			return stopped({ kind: "not-verified" }, remoteTableId, writes);

		/* An operation an earlier run left open is settled first, by reading
		 * what it named. Until it is, nothing else is sent for this table. */
		if (destination.open !== null) {
			const settled = await settleOpen(input, destination, destination.open, {
				writeIds: [],
				answered: true,
			});
			if (settled !== null) return stopped(settled, remoteTableId, writes);
			destination = await journal.read();
			remoteTableId = ledgerOf(destination)?.remoteTableId ?? null;
		}

		const tables = await hq.listTables();
		if ("success" in tables)
			return stopped(
				{ kind: "read-failed", error: tables },
				remoteTableId,
				writes,
			);
		const ledger = ledgerOf(destination);
		const retainedGlobal =
			destination.retainedPolicy?.global ?? input.retained?.global;
		const window = destination.rewriteWindow;
		const activeExpiry =
			input.rewriteWindow &&
			window?.binding === input.rewriteWindow.binding &&
			window.remoteTableId === ledger?.remoteTableId &&
			window.expiresAt !== undefined &&
			Date.parse(window.expiresAt) > now()
				? Date.parse(window.expiresAt)
				: undefined;
		const reviewRewrite = async (changesExistingColumns = false) => {
			if (!input.rewriteWindow || !ledger || !destination.revision)
				return stopped({ kind: "rewrite-window" }, remoteTableId, writes);
			const requested = await input.rewriteWindow.request(
				destination.revision,
				ledger.remoteTableId,
				changesExistingColumns,
			);
			return stopped(
				requested === "requested"
					? { kind: "rewrite-window" }
					: requested === "replaced"
						? { kind: "rewrite-window", replaced: "changed" }
						: requested === "replaced-readers"
							? { kind: "rewrite-window", replaced: "readers" }
							: requested === "replaced-elsewhere"
								? { kind: "rewrite-window", replaced: "another-publish" }
								: requested === "held"
									? { kind: "rewrite-window-held" }
									: { kind: "busy" },
				remoteTableId,
				writes,
			);
		};
		const held =
			ledger === null
				? tables.find((table) => table.tag === definition.tag)
				: (tables.find((table) => table.id === ledger.remoteTableId) ??
					tables.find((table) => table.tag === definition.tag));
		const discard = input.discard;
		if (
			discard &&
			ledger?.remoteTableId === discard.remoteTableId &&
			destination.revision &&
			!destination.pendingFixtureActivation &&
			!destination.verifiedPublishBinding &&
			!destination.writeBatchBinding &&
			!destination.rewriteWindow
		) {
			if (held === undefined && discard.digest === ABSENT_RESOURCE_DIGEST) {
				if (await discard.accept(destination.revision, null)) continue;
				return stopped({ kind: "checkpoint" }, remoteTableId, writes);
			}
			if (
				held?.id === ledger.remoteTableId &&
				held.isGlobal === (retainedGlobal ?? true) &&
				lookupJsonDefinitionDigest(definitionOf(held)) ===
					ledger.definitionDigest &&
				discard.digest !== ABSENT_RESOURCE_DIGEST
			) {
				const current = await hq.readRows(held, ledger.rows.length);
				if ("success" in current)
					return stopped(
						{ kind: "read-failed", error: current },
						remoteTableId,
						writes,
					);
				if (
					!remoteMatchesLedger(ledger, {
						id: held.id,
						tag: held.tag,
						isGlobal: true,
						definitionDigest: ledger.definitionDigest,
						rows: current,
					})
				) {
					if (canonicalJsonDigest(current) !== discard.digest)
						return stopped(
							{ kind: "review", reason: "rows-changed" },
							remoteTableId,
							writes,
						);
					if (await discard.accept(destination.revision, current)) continue;
					return stopped({ kind: "checkpoint" }, remoteTableId, writes);
				}
			}
		}
		if (
			destination.pendingFixtureActivation &&
			!destination.pendingFixtureActivation.afterRowRewrite
		) {
			const written = destination.ledger;
			const activateTable = tables.find(
				({ id }) => id === written?.remoteTableId,
			);
			if (
				!activateTable?.isGlobal ||
				!written ||
				lookupJsonDefinitionDigest(definitionOf(activateTable)) !==
					written.definitionDigest
			)
				return stopped(
					{ kind: "review", reason: "definition-changed" },
					remoteTableId,
					writes,
				);
			const pending = destination.pendingFixtureActivation;
			if (
				!pending.creation &&
				destination.mayHaveLiveReaders &&
				activeExpiry === undefined
			) {
				const inventory = await compareInventory(
					input,
					destination,
					activateTable,
				);
				if (inventory.kind === "stopped")
					return stopped(inventory.stop, remoteTableId, writes);
				return reviewRewrite();
			}
			const current = definitionOf(activateTable);
			const stagedAttribute = pending.creation?.attribute;
			if (
				stagedAttribute !== undefined &&
				(!current.itemAttributes.includes(stagedAttribute) ||
					written.rows.length !== 0)
			)
				return stopped(
					{ kind: "review", reason: "definition-changed" },
					remoteTableId,
					writes,
				);
			const desired =
				stagedAttribute === undefined
					? current
					: {
							...current,
							itemAttributes: current.itemAttributes.filter(
								(name) => name !== stagedAttribute,
							),
						};
			const activation = await runOperations({
				publish: input,
				rewriteExpiresAt: activeExpiry,
				definitionDigest: lookupJsonDefinitionDigest(desired),
				...(writeBatch &&
					destination.writeBatchBinding === writeBatch.binding && {
						writeBatchBinding: writeBatch.binding,
					}),
				operations: [
					{
						kind: "update-table",
						remoteId: activateTable.id,
						beforeDigest: written.definitionDigest,
						definition: desired,
						activateFixture: {
							count: pending.count,
							digest: pending.creation?.emptyDigest ?? pending.digest,
						},
					},
				],
				revision: destination.revision,
				remoteTableId: activateTable.id,
				table: activateTable,
				order: [],
				ledgerRanks: new Map(),
				canWrite: (performed) =>
					input.writeBudget === undefined ||
					(writes + performed < input.writeBudget.requests &&
						now() < input.writeBudget.until),
			});
			writes += activation.writes;
			if (activation.kind === "stopped")
				return stopped(activation.stop, remoteTableId, writes);
			continue;
		}

		const sameBatch =
			writeBatch !== undefined &&
			destination.writeBatchBinding === writeBatch.binding &&
			(!destination.mayHaveLiveReaders ||
				!destination.rewriteWindow ||
				activeExpiry !== undefined);

		const finish = async (revision: string) => {
			if (writeBatch?.finish) return writeBatch.finish(revision);
			return !sameBatch || writeBatch.end(revision);
		};
		let remote: LookupJsonRemote | null = null;
		if (held !== undefined) {
			/* With no ledger the tag alone decides (`tag-held-elsewhere`), and
			 * the rows of a table Nova cannot account for are not read. */
			const verifyingRows =
				ledger !== null &&
				held.id === ledger.remoteTableId &&
				held.isGlobal === (retainedGlobal ?? true) &&
				lookupJsonDefinitionDigest(definitionOf(held)) ===
					ledger.definitionDigest;
			const resumeFromLedger =
				sameBatch ||
				(activeExpiry !== undefined &&
					window?.verifiedDuringEarlierWindow === true &&
					window.revision === destination.revision);
			if (verifyingRows && resumeFromLedger && hq.inventory) {
				const scope = await hq.inventory.count(held);
				if ("success" in scope)
					return stopped(
						{ kind: "read-failed", error: scope },
						remoteTableId,
						writes,
					);
				if (scope.count !== ledger.rows.length)
					return stopped(
						{ kind: "review", reason: "rows-changed" },
						remoteTableId,
						writes,
					);
			}
			const inventory = verifyingRows
				? resumeFromLedger
					? { kind: "matched" as const, rows: remoteLedgerRows(ledger.rows) }
					: await compareInventory(input, destination, held)
				: null;
			if (inventory?.kind === "stopped")
				return stopped(inventory.stop, remoteTableId, writes);
			remote = {
				id: held.id,
				tag: held.tag,
				isGlobal: held.isGlobal,
				definitionDigest: lookupJsonDefinitionDigest(definitionOf(held)),
				rows: inventory?.rows ?? [],
			};
		}

		let verifiedPriorShape: HqLookupJsonDefinition | undefined;
		if (
			held !== undefined &&
			remote?.id === ledger?.remoteTableId &&
			remote?.definitionDigest === ledger?.definitionDigest &&
			definitionDigest !== ledger?.definitionDigest
		) {
			const prior = definitionOf(held);
			if (
				input.retained &&
				hq.updateRetainedAttributes &&
				maintainsLookupFieldDeclarations(prior, definition)
			)
				verifiedPriorShape = prior;
			else if (
				!input.retained &&
				remote?.isGlobal &&
				hq.readFixture &&
				hq.updateDefinition &&
				prior.tag === definition.tag
			) {
				const fixture = sameBatch ? undefined : await hq.readFixture(held);
				if (fixture && "success" in fixture)
					return stopped(
						{ kind: "read-failed", error: fixture },
						remoteTableId,
						writes,
					);
				if (!fixture || fixture.indexedFields.length === 0)
					verifiedPriorShape = prior;
			}
		}
		const assignmentUpdate =
			input.retained?.assignmentDigest !== undefined &&
			destination.retainedPolicy?.ownerDigest !==
				input.retained.assignmentDigest
				? input.retained.updateAssignments
				: undefined;
		const editedRows = assignmentUpdate && input.retained?.assignmentRows;
		const denseAssignmentRanks =
			ledger &&
			editedRows &&
			assignmentWorkbookNeedsDistinctRanks(
				ledger.rows.map(({ remoteId, sortKey, digest }) => ({
					id: remoteId,
					sortKey,
					digest,
				})),
				new Set(
					ledger.rows.flatMap(({ novaRowId, remoteId }) =>
						editedRows.has(novaRowId) ? [remoteId] : [],
					),
				),
			);
		const plan = planLookupJsonPublish({
			definition,
			rows,
			ledger,
			remote,
			verifiedPriorShape,
			retainedGlobal,
			...(denseAssignmentRanks && { denseAssignmentRanks: true }),
		});
		if (plan.kind === "review")
			return stopped(
				{ kind: "review", reason: plan.reason },
				remoteTableId,
				writes,
			);
		let operations = plan.operations;
		const desiredGlobal = input.retained?.desiredGlobal;
		// Update and verify owners under the table's current distribution.
		// Only then can a separate change expose or restrict the new rows.
		if (
			held &&
			!assignmentUpdate &&
			retainedGlobal !== undefined &&
			desiredGlobal !== undefined &&
			retainedGlobal !== desiredGlobal
		) {
			if (
				!hq.updateDistribution ||
				!destination.retainedPolicy?.assignmentEvidence
			)
				return stopped(
					{ kind: "review", reason: "schema-change" },
					remoteTableId,
					writes,
				);
			const change: LookupJsonOperation = {
				kind: "update-distribution",
				remoteId: held.id,
				tag: held.tag,
				beforeGlobal: retainedGlobal,
				isGlobal: desiredGlobal,
			};
			operations = desiredGlobal
				? [...operations, change]
				: [change, ...operations];
		}
		const onlyOperation = operations.length === 1 ? operations[0] : undefined;
		const rewrite =
			ledger !== null &&
			destination.mayHaveLiveReaders === true &&
			(operations.length > 1 ||
				assignmentUpdate !== undefined ||
				onlyOperation?.kind === "update-table" ||
				onlyOperation?.kind === "update-retained-attributes" ||
				onlyOperation?.kind === "update-distribution" ||
				(onlyOperation?.kind === "create-row" &&
					rows.at(-1)?.novaRowId !== onlyOperation.novaRowId) ||
				(operations.length > 0 && window !== undefined));
		if (rewrite && activeExpiry === undefined)
			return reviewRewrite(
				verifiedPriorShape !== undefined &&
					!isAdditiveLookupJsonDefinition(verifiedPriorShape, definition),
			);
		if (operations.length === 0 && ledger !== null) {
			if (destination.pendingFixtureActivation?.afterRowRewrite) {
				if (destination.mayHaveLiveReaders && activeExpiry === undefined)
					return reviewRewrite(true);
				const fixture = input.fixtureWitness ?? inlineFixtureWitness(input);
				const observed = held && (await hq.readFixture?.(held));
				if (observed && "success" in observed)
					return stopped(
						{ kind: "read-failed", error: observed },
						remoteTableId,
						writes,
					);
				if (!fixture || !observed || !fixtureMatches(observed, fixture))
					return stopped({ kind: "not-verified" }, remoteTableId, writes);
				const activation = await runOperations({
					publish: input,
					rewriteExpiresAt: activeExpiry,
					writeBatchBinding: sameBatch ? writeBatch?.binding : undefined,
					definitionDigest,
					operations: [
						{
							kind: "update-table",
							remoteId: ledger.remoteTableId,
							beforeDigest: definitionDigest,
							definition,
							activateFixture: fixture,
						},
					],
					revision: destination.revision,
					remoteTableId: ledger.remoteTableId,
					table: held ?? null,
					order: [],
					ledgerRanks: new Map(),
					canWrite: (performed) =>
						input.writeBudget === undefined ||
						(writes + performed < input.writeBudget.requests &&
							now() < input.writeBudget.until),
				});
				writes += activation.writes;
				if (activation.kind === "stopped")
					return stopped(activation.stop, remoteTableId, writes);
				continue;
			}
			if (assignmentUpdate && held && destination.revision) {
				if (
					input.writeBudget &&
					(writes >= input.writeBudget.requests ||
						now() >= input.writeBudget.until)
				)
					return stopped({ kind: "checkpoint" }, remoteTableId, writes);
				const result = await assignmentUpdate(
					held,
					destination,
					() => verifyAssignmentInventory(input, held),
					{
						batch: sameBatch ? writeBatch?.binding : undefined,
						rewrite:
							activeExpiry === undefined
								? undefined
								: input.rewriteWindow?.binding,
					},
				);
				writes += result.writes;
				if (result.stop) return stopped(result.stop, remoteTableId, writes);
				continue;
			}
			if (
				!sameBatch &&
				!window?.changesExistingColumns &&
				!window?.interrupted
			) {
				if (destination.revision === null) continue;
				if (input.retained && held) {
					const stop = await input.retained.verify(held, destination.revision);
					if (stop) return stopped(stop, remoteTableId, writes);
				}
				if (await finish(destination.revision))
					return {
						kind: "published",
						remoteTableId: ledger.remoteTableId,
						writes,
					};
				if (await heldByAnotherWindow(input, destination.revision))
					return stopped(
						{ kind: "rewrite-window-held" },
						remoteTableId,
						writes,
					);
				continue;
			}
			const verified = await verify(input);
			if (verified.kind !== "verified")
				return stopped(verified.stop, verified.remoteTableId, writes);
			if (!(await finish(verified.revision))) {
				if (await heldByAnotherWindow(input, verified.revision))
					return stopped(
						{ kind: "rewrite-window-held" },
						verified.remoteTableId,
						writes,
					);
				continue;
			}
			return {
				kind: "published",
				remoteTableId: verified.remoteTableId,
				writes,
			};
		}
		const needsWriteBatch =
			writeBatch !== undefined &&
			ledger !== null &&
			(rewrite ||
				ledger.rows.length > RESUMABLE_INVENTORY_ROWS ||
				rows.length > RESUMABLE_INVENTORY_ROWS);
		if (
			needsWriteBatch &&
			!sameBatch &&
			(!destination.revision || !(await writeBatch.begin(destination.revision)))
		)
			continue;

		if (
			assignmentUpdate &&
			held &&
			!destination.retainedPolicy?.needsRestoreVerification
		) {
			const check = input.retained?.verifyPriorOwnership;
			const stop = check
				? await check(held)
				: ({ kind: "not-verified" } as const);
			if (stop) return stopped(stop, remoteTableId, writes);
		}
		await input.retained?.checkBeforeWrites?.();
		const ran = await runOperations({
			publish: input,
			rewriteExpiresAt: activeExpiry,
			writeBatchBinding:
				needsWriteBatch || sameBatch ? writeBatch?.binding : undefined,
			definitionDigest,
			operations,
			revision: destination.revision,
			remoteTableId,
			table: held ?? null,
			order: rows.map((row) => row.novaRowId),
			ledgerRanks: new Map(
				(ledger?.rows ?? []).map((row) => [row.novaRowId, row.sortKey]),
			),
			canWrite: (inRun) =>
				input.writeBudget === undefined ||
				(writes + inRun < input.writeBudget.requests &&
					now() < input.writeBudget.until),
		});
		writes += ran.writes;
		remoteTableId = ran.remoteTableId;
		if (ran.kind === "replan") continue;
		if (ran.kind === "stopped") return stopped(ran.stop, remoteTableId, writes);
		if (
			assignmentUpdate ||
			destination.pendingFixtureActivation?.afterRowRewrite
		)
			continue;

		/* Every write landed. CommCare HQ's table must now be exactly the
		 * ledger's, each row at its rank in Nova's order. */
		const verified = await verify(input);
		if (verified.kind !== "verified")
			return stopped(verified.stop, verified.remoteTableId, writes);
		if (writeBatch?.finish) {
			if (!(await writeBatch.finish(verified.revision))) {
				/* Another person's running window refuses the receipt on every
				 * replan, so it stops here; anything else is planned again. */
				if (await heldByAnotherWindow(input, verified.revision))
					return stopped(
						{ kind: "rewrite-window-held" },
						verified.remoteTableId,
						writes,
					);
				continue;
			}
		} else if (
			(needsWriteBatch || sameBatch) &&
			!(await writeBatch?.end(verified.revision))
		) {
			continue;
		}
		return { kind: "published", remoteTableId: verified.remoteTableId, writes };
	}
	return stopped({ kind: "busy" }, remoteTableId, writes);
}

type RunResult =
	| { kind: "done"; writes: number; remoteTableId: string | null }
	| { kind: "replan"; writes: number; remoteTableId: string | null }
	| {
			kind: "stopped";
			stop: LookupJsonStop;
			writes: number;
			remoteTableId: string | null;
	  };

async function runOperations(input: {
	readonly publish: LookupJsonPublishInput;
	readonly writeBatchBinding?: string;
	readonly rewriteExpiresAt?: number;
	readonly definitionDigest: string;
	readonly operations: readonly LookupJsonOperation[];
	readonly revision: string | null;
	readonly remoteTableId: string | null;
	/** CommCare HQ's table the plan read, null before a create makes it. */
	readonly table: HqLookupTable | null;
	/** Nova's row order. */
	readonly order: readonly string[];
	/** Each kept row's rank before this run. */
	readonly ledgerRanks: ReadonlyMap<string, number>;
	readonly canWrite: (writes: number) => boolean;
}): Promise<RunResult> {
	const { hq, journal } = input.publish;
	let revision = input.revision;
	const remoteTableId = input.remoteTableId;
	const table = input.table;
	let writes = 0;
	/* The rank each row holds once this run is through: planned for a row
	 * still to be written, CommCare HQ's for a row it created. */
	const finalRank = new Map<string, number>(input.ledgerRanks);
	for (const operation of input.operations)
		if (operation.kind === "create-row" || operation.kind === "update-row")
			finalRank.set(operation.novaRowId, operation.row.sortKey);
	const position = new Map(input.order.map((id, index) => [id, index]));
	let index = 0;
	let adjustment: LookupJsonWritableOperation | undefined;
	while (adjustment || index < input.operations.length) {
		if (!input.canWrite(writes))
			return {
				kind: "stopped",
				stop: { kind: "checkpoint" },
				writes,
				remoteTableId,
			};
		const next =
			adjustment ?? (await materializeOperation(input.operations[index++]));
		adjustment = undefined;
		// A normal HQ 201 does not name the table. The same POST puts a
		// unique witness in the rowless definition so another table of the
		// same tag cannot account for our create.
		const attribute =
			next.kind === "create-table"
				? `nova_create_${randomUUID().replaceAll("-", "")}`
				: undefined;
		const operation =
			next.kind === "create-table" && attribute
				? {
						...next,
						definition: {
							...next.definition,
							itemAttributes: [...next.definition.itemAttributes, attribute],
						},
					}
				: next;
		if (
			operation.kind === "update-table" ||
			operation.kind === "update-retained-attributes"
		) {
			const current = await journal.read();
			if (current.open !== null || current.revision !== revision || !table)
				return { kind: "replan", writes, remoteTableId };
			const staged = await compareInventory(input.publish, current, table);
			if (staged.kind === "stopped")
				return { ...staged, writes, remoteTableId };
			if (
				!current.ledger ||
				staged.rows.length !== current.ledger.rows.length ||
				staged.rows.some((row, position) => {
					const expected = current.ledger?.rows[position];
					return (
						expected?.remoteId !== row.id ||
						expected.sortKey !== row.sortKey ||
						expected.digest !== row.digest
					);
				})
			)
				return {
					kind: "stopped",
					stop: { kind: "review", reason: "rows-changed" },
					writes,
					remoteTableId,
				};
		}
		let stagedFixture:
			| { readonly count: number; readonly digest: string }
			| undefined;
		if (operation.kind === "update-table" && operation.retireItemAttributes) {
			if (!table || !hq.readFixture)
				return {
					kind: "stopped",
					stop: { kind: "review", reason: "schema-change" },
					writes,
					remoteTableId,
				};
			const staged = await hq.readFixture(
				table,
				operation.definition.itemAttributes,
			);
			if ("success" in staged)
				return {
					kind: "stopped",
					stop: { kind: "read-failed", error: staged },
					writes,
					remoteTableId,
				};
			if (staged.indexedFields.length)
				return {
					kind: "stopped",
					stop: { kind: "review", reason: "schema-change" },
					writes,
					remoteTableId,
				};
			stagedFixture = staged;
		}
		const journalEntry = lookupJsonJournalEntry(
			operation,
			plannedRowDigest,
			operation.kind === "create-table" || operation.kind === "update-table"
				? lookupJsonDefinitionDigest(operation.definition)
				: input.definitionDigest,
			operation.kind === "update-table"
				? (stagedFixture ??
						input.publish.fixtureWitness ??
						inlineFixtureWitness(input.publish))
				: undefined,
		);
		const entry =
			journalEntry.kind === "create-table" &&
			operation.kind === "create-table" &&
			attribute
				? {
						...journalEntry,
						creationWitness: {
							attribute,
							empty: {
								count: 0 as const,
								digest: lookupJsonFixtureWitness(operation.definition).finish()
									.digest,
							},
						},
					}
				: journalEntry;
		const distribution =
			operation.kind === "update-distribution"
				? await journal.read()
				: undefined;
		if (
			distribution &&
			(distribution.open ||
				distribution.revision !== revision ||
				!distribution.ledger ||
				!table)
		)
			return { kind: "replan", writes, remoteTableId };
		if (
			operation.kind === "update-distribution" &&
			operation.isGlobal &&
			distribution &&
			table
		) {
			const inventory = await compareInventory(
				input.publish,
				distribution,
				table,
			);
			if (inventory.kind === "stopped")
				return { ...inventory, writes, remoteTableId };
			if (
				!distribution.ledger ||
				!remoteMatchesLedger(distribution.ledger, {
					id: table.id,
					tag: table.tag,
					isGlobal: table.isGlobal,
					definitionDigest: input.definitionDigest,
					rows: inventory.rows,
				})
			)
				return {
					kind: "stopped",
					stop: { kind: "review", reason: "rows-changed" },
					writes,
					remoteTableId,
				};
		}
		const admission = await journal.admit(
			entry,
			revision,
			input.writeBatchBinding,
			input.rewriteExpiresAt === undefined
				? undefined
				: input.publish.rewriteWindow?.binding,
		);
		if (admission.kind === "stale")
			return { kind: "replan", writes, remoteTableId };
		if (admission.kind === "busy")
			return { kind: "stopped", stop: { kind: "busy" }, writes, remoteTableId };
		if (admission.kind === "refused")
			return {
				kind: "stopped",
				stop: { kind: "admission", reason: admission.reason },
				writes,
				remoteTableId,
			};
		/* A row an update or delete names is read again once its request is
		 * admitted and just before it goes: a person may have changed the row
		 * in CommCare HQ since the plan read the table, and CommCare HQ's row
		 * resource writes whatever it is sent, with no precondition of its
		 * own, so a full PUT would put Nova's row over that change. A row no
		 * longer as the ledger holds it settles the request unsent and stops
		 * the table for a person. */
		if (operation.kind === "update-row" || operation.kind === "delete-row") {
			if (table === null)
				throw new Error("A row write was planned before its table was found.");
			const current = await hq.readRow(table, operation.remoteId);
			const changed =
				current === "missing" ||
				("success" in current
					? null
					: current.sortKey !== operation.before.sortKey ||
						current.digest !== operation.before.digest);
			if (changed !== false) {
				await journal.settle(
					admission.operationId,
					{ kind: "not-applied" },
					{ writeIds: admission.writeIds, answered: true },
				);
				return {
					kind: "stopped",
					stop:
						current !== "missing" && "success" in current
							? { kind: "read-failed", error: current }
							: { kind: "review", reason: "rows-changed" },
					writes,
					remoteTableId,
				};
			}
		}
		if (
			operation.kind === "update-distribution" ||
			operation.kind === "update-retained-attributes"
		) {
			const current = await hq.listTables();
			const actual =
				"success" in current
					? undefined
					: current.find(({ id }) => id === operation.remoteId);
			if (
				!actual ||
				(operation.kind === "update-distribution"
					? actual.isGlobal !== operation.beforeGlobal ||
						lookupJsonDefinitionDigest(definitionOf(actual)) !==
							distribution?.ledger?.definitionDigest
					: actual.isGlobal !== table?.isGlobal ||
						lookupJsonDefinitionDigest(definitionOf(actual)) !==
							operation.beforeDigest ||
						!maintainsLookupFieldDeclarations(
							definitionOf(actual),
							operation.definition,
						))
			) {
				await journal.settle(
					admission.operationId,
					{ kind: "not-applied" },
					{
						writeIds: admission.writeIds,
						answered: true,
					},
				);
				return {
					kind: "stopped",
					stop:
						"success" in current
							? { kind: "read-failed", error: current }
							: { kind: "review", reason: "definition-changed" },
					writes,
					remoteTableId,
				};
			}
			if (
				actual &&
				operation.kind === "update-distribution" &&
				!operation.isGlobal
			) {
				const verify = input.publish.retained?.verifyPriorOwnership;
				if (verify) {
					let read: HeldRead<LookupJsonStop | null>;
					try {
						read = await readWhileHeld(
							journal,
							admission,
							input.publish.holdMs,
							() => verify(actual),
						);
					} catch (error) {
						await journal.settle(
							admission.operationId,
							{ kind: "not-applied" },
							{ writeIds: admission.writeIds, answered: true },
						);
						throw error;
					}
					if (read.kind === "lost")
						return {
							kind: "stopped",
							stop: {
								kind: read.dispatch === "expired" ? "checkpoint" : "busy",
							},
							writes,
							remoteTableId,
						};
					const stop = read.value;
					if (stop) {
						await journal.settle(
							admission.operationId,
							{ kind: "not-applied" },
							{ writeIds: admission.writeIds, answered: true },
						);
						return { kind: "stopped", stop, writes, remoteTableId };
					}
				}
			}
		}
		if (operation.kind === "update-table") {
			const lookup = await hq.listTables();
			const current =
				"success" in lookup
					? undefined
					: lookup.find(({ id }) => id === operation.remoteId);
			const validDefinition =
				current?.isGlobal &&
				lookupJsonDefinitionDigest(definitionOf(current)) ===
					operation.beforeDigest;
			const fixture = validDefinition
				? await hq.readFixture?.(current)
				: undefined;
			const actualCount =
				fixture && !("success" in fixture) ? fixture.count : undefined;
			if (
				!fixture ||
				"success" in fixture ||
				fixture.indexedFields.length > 0 ||
				(entry.kind === "update-table" &&
					(actualCount !== entry.fixture.count ||
						(entry.activateFixture && fixture.digest !== entry.fixture.digest)))
			) {
				await journal.settle(
					admission.operationId,
					{ kind: "not-applied" },
					{ writeIds: admission.writeIds, answered: true },
				);
				const error =
					"success" in lookup
						? lookup
						: fixture && "success" in fixture
							? fixture
							: undefined;
				return {
					kind: "stopped",
					stop: error
						? { kind: "read-failed", error }
						: { kind: "review", reason: "schema-change" },
					writes,
					remoteTableId,
				};
			}
		}

		if (
			input.rewriteExpiresAt !== undefined &&
			(input.publish.now ?? Date.now)() >= input.rewriteExpiresAt
		) {
			await journal.settle(
				admission.operationId,
				{ kind: "not-applied" },
				{ writeIds: admission.writeIds, answered: true },
			);
			return {
				kind: "stopped",
				stop: { kind: "rewrite-window" },
				writes,
				remoteTableId,
			};
		}
		/* Everything between the admission and here (the reads above; a native
		 * ownership read renews the hold as it runs) is time a later publisher
		 * counts against this request's hold. Its hold starts again now, or,
		 * where another publisher has settled it or its hold has passed,
		 * nothing is sent. */
		const dispatch = await journal.dispatch(
			admission.operationId,
			admission.writeIds,
		);
		if (dispatch !== "sending")
			return {
				kind: "stopped",
				stop: { kind: dispatch === "expired" ? "checkpoint" : "busy" },
				writes,
				remoteTableId,
			};
		const outcome = await send(
			hq,
			operation,
			remoteTableId,
			input.rewriteExpiresAt,
		);
		const answered = outcome.kind !== "uncertain";
		const writeIds = admission.writeIds;
		if (outcome.kind === "rewrite-window-ended") {
			await journal.settle(
				admission.operationId,
				{ kind: "not-applied" },
				{ writeIds, answered: true },
			);
			return {
				kind: "stopped",
				stop: { kind: "rewrite-window" },
				writes,
				remoteTableId,
			};
		}
		writes++;

		if (outcome.kind === "not-applied") {
			await journal.settle(
				admission.operationId,
				{ kind: "not-applied" },
				{ writeIds, answered },
			);
			return {
				kind: "stopped",
				stop: { kind: "refused", error: outcome.error },
				writes,
				remoteTableId,
			};
		}

		if (
			operation.kind === "update-table" &&
			operation.activateFixture &&
			outcome.kind === "applied"
		) {
			revision = await journal.settle(
				admission.operationId,
				{ kind: "applied" },
				{ writeIds, answered },
			);
			continue;
		}

		if (
			outcome.kind === "uncertain" ||
			operation.kind === "create-table" ||
			operation.kind === "update-table" ||
			operation.kind === "update-distribution" ||
			operation.kind === "update-retained-attributes"
		) {
			revision = await journal.settle(
				admission.operationId,
				{ kind: "uncertain" },
				{ writeIds, answered },
			);
			const destination = await journal.read();
			if (destination.open === null)
				throw new Error("An uncertain JSON operation was not left open.");
			const settled = await settleOpen(
				input.publish,
				destination,
				destination.open,
				{ writeIds: [], answered: false },
			);
			if (settled !== null)
				return { kind: "stopped", stop: settled, writes, remoteTableId };
			/* The read found it landed. The rest of the plan rests on the new
			 * revision, so it is made again over the ledger as it now stands. */
			return { kind: "replan", writes, remoteTableId };
		}

		if (operation.kind === "create-row") {
			const created = outcome.value as { id: string; sortKey: number };
			revision = await journal.settle(
				admission.operationId,
				{ kind: "applied", remoteId: created.id, sortKey: created.sortKey },
				{ writeIds, answered },
			);
			/* CommCare HQ appended the row at its own rank. Where that rank
			 * breaks Nova's order between the row's neighbours, the row is
			 * moved to the rank the plan chose, with the same full PUT. */
			const at = position.get(operation.novaRowId) as number;
			const lower = neighbourRank(input.order, finalRank, at, -1);
			const upper = neighbourRank(input.order, finalRank, at, 1);
			if (
				(lower === undefined || lower < created.sortKey) &&
				(upper === undefined || created.sortKey < upper)
			) {
				finalRank.set(operation.novaRowId, created.sortKey);
				continue;
			}
			adjustment = {
				kind: "update-row",
				novaRowId: operation.novaRowId,
				remoteId: created.id,
				row: operation.row,
				before: {
					sortKey: created.sortKey,
					digest: lookupJsonRowDigest(operation.row),
				},
			};
			continue;
		}

		revision = await journal.settle(
			admission.operationId,
			{ kind: "applied" },
			{ writeIds, answered },
		);
	}
	return { kind: "done", writes, remoteTableId };
}

/** The final rank of the nearest row before (`step` -1) or after (+1) position `at`. */
function neighbourRank(
	order: readonly string[],
	ranks: ReadonlyMap<string, number>,
	at: number,
	step: -1 | 1,
): number | undefined {
	const next = order[at + step];
	return next === undefined ? undefined : ranks.get(next);
}

type LookupJsonRowWrite = Extract<
	LookupJsonOperation,
	{ kind: "create-row" | "update-row" }
>;
type WritableRow<Operation> = Operation extends LookupJsonRowWrite
	? Omit<Operation, "row"> & { readonly row: HqLookupJsonRow }
	: Operation;
type LookupJsonWritableOperation = WritableRow<LookupJsonOperation>;

function plannedRowDigest(operation: LookupJsonOperation): string {
	if (operation.kind !== "create-row" && operation.kind !== "update-row")
		return "";
	return "contentDigest" in operation.row
		? operation.row.contentDigest
		: lookupJsonRowDigest(operation.row);
}

/** Re-read the exact staged bytes before reserving a remote write. A changed
 * or no longer authorized row has no write to recover. */
async function materializeOperation(
	operation: LookupJsonOperation,
): Promise<LookupJsonWritableOperation> {
	if (operation.kind !== "create-row" && operation.kind !== "update-row")
		return operation;
	const { row } = operation;
	if (!("readContent" in row)) return { ...operation, row };
	const content = await row.readContent();
	if (lookupJsonRowDigest(content) !== row.contentDigest)
		throw new LookupError(
			"conflict",
			"The lookup row changed during preparation.",
		);
	return { ...operation, row: { ...content, sortKey: row.sortKey } };
}

async function send(
	hq: LookupJsonHq,
	operation: LookupJsonWritableOperation,
	remoteTableId: string | null,
	writeBefore?: number,
): Promise<LookupJsonWriteResult<unknown>> {
	if (operation.kind === "create-table")
		return hq.createTable(operation.definition, writeBefore);
	if (operation.kind === "update-table") {
		if (!hq.updateDefinition)
			throw new Error(
				"An unverified transport cannot update lookup definitions.",
			);
		return hq.updateDefinition(
			operation.remoteId,
			operation.definition,
			writeBefore,
		);
	}
	if (operation.kind === "update-distribution") {
		if (!hq.updateDistribution)
			throw new Error(
				"An unverified transport cannot update lookup distribution.",
			);
		return hq.updateDistribution(
			operation.remoteId,
			operation.tag,
			operation.isGlobal,
			writeBefore,
		);
	}
	if (operation.kind === "update-retained-attributes") {
		if (!hq.updateRetainedAttributes)
			throw new Error(
				"An unverified transport cannot update retained lookup attributes.",
			);
		return hq.updateRetainedAttributes(
			operation.remoteId,
			operation.definition,
			writeBefore,
		);
	}
	if (remoteTableId === null)
		throw new Error("A row write was planned before its table was found.");
	switch (operation.kind) {
		case "create-row":
			return hq.createRow(remoteTableId, operation.row, writeBefore);
		case "update-row":
			return hq.updateRow(
				remoteTableId,
				operation.remoteId,
				operation.row,
				writeBefore,
			);
		case "delete-row":
			return hq.deleteRow(operation.remoteId, writeBefore);
	}
}

async function verifyAssignmentInventory(
	input: LookupJsonPublishInput,
	native: HqLookupTable,
): Promise<LookupJsonStop | null> {
	const destination = await input.journal.read();
	const { ledger } = destination;
	if (!ledger) return { kind: "not-verified" };
	const listed = await input.hq.listTables();
	if ("success" in listed) return { kind: "read-failed", error: listed };
	const current = listed.find(({ id }) => id === native.id);
	if (
		!current ||
		current.isGlobal !== native.isGlobal ||
		current.tag !== ledger.tag ||
		lookupJsonDefinitionDigest(definitionOf(current)) !==
			ledger.definitionDigest
	)
		return { kind: "not-verified" };
	const checked = await compareInventory(input, destination, current);
	if (checked.kind === "stopped") return checked.stop;
	return remoteMatchesLedger(ledger, {
		...current,
		definitionDigest: ledger.definitionDigest,
		rows: checked.rows,
	})
		? null
		: { kind: "not-verified" };
}

/**
 * Settle an open operation by reading what it named. Null where it settled
 * (applied, or not applied once it can no longer land); otherwise why the
 * table waits.
 */
async function settleOpen(
	input: LookupJsonPublishInput,
	destination: LookupJsonDestination,
	open: LookupJsonOpenOperation,
	writes: { readonly writeIds: readonly string[]; readonly answered: boolean },
): Promise<LookupJsonStop | null> {
	const { hq, journal } = input;
	const landedNoLonger =
		(input.now ?? Date.now)() >= open.admittedAt.getTime() + input.holdMs;
	const settle = async (settlement: LookupJsonSettlement) => {
		await journal.settle(open.id, settlement, writes);
	};
	const notYet = async (): Promise<LookupJsonStop | null> => {
		if (!landedNoLonger) return { kind: "unknown-outcome" };
		/* Settled only if its hold was not started again meanwhile: its
		 * publisher may have sent it while CommCare HQ was being read. */
		try {
			await settle({ kind: "not-applied", heldSince: open.admittedAt });
		} catch (error) {
			if (error instanceof LookupJsonHoldRestartedError)
				return { kind: "unknown-outcome" };
			throw error;
		}
		return null;
	};
	// Row contents and identities cannot prove which owners a workbook
	// changed. An unanswered assignment write needs a fresh owner receipt.
	if (open.kind === "update-assignments") {
		const window = destination.rewriteWindow;
		const continuous =
			!destination.mayHaveLiveReaders ||
			(window !== undefined &&
				window.binding === input.rewriteWindow?.binding &&
				window.remoteTableId === open.remoteId &&
				window.expiresAt !== undefined &&
				Date.parse(window.expiresAt) > (input.now ?? Date.now)());
		if (
			continuous &&
			open.acknowledged &&
			open.state === "admitted" &&
			input.retained?.resumeAssignments
		) {
			const tables = await hq.listTables();
			if ("success" in tables) return { kind: "read-failed", error: tables };
			const table = tables.find(
				({ id, tag }) => id === open.remoteId && tag === open.tag,
			);
			if (!table || table.isGlobal !== destination.retainedPolicy?.global)
				return { kind: "assignment-receipt" };
			return input.retained.resumeAssignments(table, destination, () =>
				verifyAssignmentInventory(input, table),
			);
		}
		return open.acknowledged || landedNoLonger
			? { kind: "assignment-receipt" }
			: { kind: "unknown-outcome" };
	}
	const tables = await hq.listTables();
	if ("success" in tables) return { kind: "read-failed", error: tables };

	if (open.kind === "create-table") {
		const found = tables.find((table) => table.tag === open.tag);
		if (found === undefined) return notYet();
		if (
			found.isGlobal &&
			lookupJsonDefinitionDigest(definitionOf(found)) === open.definitionDigest
		) {
			const witness = open.creationWitness;
			const ownCreate =
				witness !== undefined &&
				found.itemAttributes.includes(witness.attribute);
			if (
				(ownCreate || (open.selectedRemoteId === found.id && landedNoLonger)) &&
				hq.readFixture
			) {
				const rows = await hq.readRows(found, 0);
				if ("success" in rows) return { kind: "read-failed", error: rows };
				if (rows.length !== 0)
					return { kind: "review", reason: "rows-changed" };
				const fixture = await hq.readFixture(found);
				if ("success" in fixture)
					return { kind: "read-failed", error: fixture };
				if (
					fixture.count !== 0 ||
					fixture.indexedFields.length !== 0 ||
					(witness && !fixtureMatches(fixture, witness.empty))
				)
					return { kind: "review", reason: "schema-change" };
				const definitionError = await hq.inventory?.verifyDefinition(found);
				if (definitionError)
					return { kind: "read-failed", error: definitionError };
				await settle({ kind: "applied", remoteId: found.id });
				return null;
			}
			await settle({ kind: "review" });
			return { kind: "unnamed-table" };
		}
		await settle({ kind: "review" });
		return { kind: "unexpected-outcome" };
	}

	const ledger = destination.ledger;
	const table =
		ledger === null
			? undefined
			: tables.find((candidate) => candidate.id === ledger.remoteTableId);
	if (ledger === null || table === undefined) {
		await settle({ kind: "review" });
		return { kind: "review", reason: "table-moved" };
	}

	if (open.kind === "update-distribution") {
		if (
			table.tag !== open.tag ||
			table.id !== open.remoteId ||
			lookupJsonDefinitionDigest(definitionOf(table)) !==
				ledger.definitionDigest
		) {
			await settle({ kind: "review" });
			return { kind: "review", reason: "definition-changed" };
		}
		if (table.isGlobal === open.beforeGlobal) return notYet();
		await settle({ kind: "applied" });
		return null;
	}

	if (open.kind === "update-retained-attributes") {
		const digest = lookupJsonDefinitionDigest(definitionOf(table));
		if (
			table.tag !== open.tag ||
			table.id !== open.remoteId ||
			table.isGlobal !== destination.retainedPolicy?.global ||
			(digest !== open.beforeDigest && digest !== open.definitionDigest)
		) {
			await settle({ kind: "review" });
			return { kind: "review", reason: "definition-changed" };
		}
		if (digest === open.beforeDigest) return notYet();
		await settle({ kind: "applied" });
		return null;
	}

	if (open.kind === "update-table") {
		if (
			!table.isGlobal ||
			table.tag !== open.tag ||
			table.id !== open.remoteId
		) {
			await settle({ kind: "review" });
			return { kind: "review", reason: "definition-changed" };
		}
		const digest = lookupJsonDefinitionDigest(definitionOf(table));
		// A refresh changes only HQ's modification timestamp. Its acknowledged
		// response is enough; if lost, wait for the write fence, then repeat it.
		if (digest === open.beforeDigest) return notYet();
		if (digest !== open.definitionDigest || !hq.readFixture) {
			await settle({ kind: "review" });
			return { kind: "unexpected-outcome" };
		}
		// A native full restore refreshes the cache and verifies this write's
		// intended bytes even if the app or table was edited since admission.
		const fixture = await hq.readFixture(table);
		if ("success" in fixture) return { kind: "read-failed", error: fixture };
		if (!fixtureMatches(fixture, open.fixture)) {
			await settle({ kind: "review" });
			return { kind: "review", reason: "rows-changed" };
		}
		await settle({ kind: "applied" });
		return null;
	}

	if (open.kind === "create-row") {
		/* The journal's policy, not the plan's copy: a distribution change
		 * this same publish settled moments ago is Nova's own. */
		const global =
			destination.retainedPolicy?.global ?? input.retained?.global ?? true;
		if (
			table.isGlobal !== global ||
			lookupJsonDefinitionDigest(definitionOf(table)) !==
				ledger.definitionDigest
		) {
			await settle({ kind: "review" });
			return {
				kind: "review",
				reason: table.isGlobal === global ? "definition-changed" : "not-global",
			};
		}
		const row =
			open.selectedRemoteId && landedNoLonger
				? await hq.readRow(table, open.selectedRemoteId)
				: "missing";
		if (row !== "missing") {
			if ("success" in row) return { kind: "read-failed", error: row };
			const last = ledger.rows.at(-1);
			if (
				row.id !== open.selectedRemoteId ||
				row.digest !== open.digest ||
				row.sortKey !== (last === undefined ? 0 : last.sortKey + 1) ||
				ledger.rows.some((known) => known.remoteId === row.id)
			)
				return { kind: "unnamed-row" };
			const rows = [
				...ledger.rows,
				{
					novaRowId: open.rowId,
					remoteId: row.id,
					sortKey: row.sortKey,
					digest: row.digest,
				},
			];
			const inventory = await compareInventory(
				input,
				{ ...destination, ledger: { ...ledger, rows } },
				table,
			);
			if (inventory.kind === "stopped") return inventory.stop;
			if (
				inventory.rows.length !== rows.length ||
				rows.some((expected, i) => {
					const held = inventory.rows[i];
					return (
						held.id !== expected.remoteId ||
						held.sortKey !== expected.sortKey ||
						held.digest !== expected.digest
					);
				})
			)
				return { kind: "review", reason: "rows-changed" };
			await settle({ kind: "applied", remoteId: row.id, sortKey: row.sortKey });
			return null;
		}
		const inventory = await compareInventory(input, destination, table);
		if (inventory.kind === "stopped") {
			if (inventory.stop.kind === "review") {
				await settle({ kind: "review" });
				return { kind: "unnamed-row" };
			}
			return inventory.stop;
		}
		const known = new Set(ledger.rows.map((row) => row.remoteId));
		const strangers = inventory.rows.filter((row) => !known.has(row.id));
		if (strangers.length === 0) {
			if (
				ledger.rows.length === inventory.rows.length &&
				ledger.rows.every(
					(row, index) =>
						row.remoteId === inventory.rows[index]?.id &&
						row.sortKey === inventory.rows[index]?.sortKey &&
						row.digest === inventory.rows[index]?.digest,
				)
			)
				return notYet();
			await settle({ kind: "review" });
			return { kind: "review", reason: "rows-changed" };
		}
		/* A row Nova did not acknowledge. Its values might be the ones Nova
		 * sent, but a value never identifies a row, so a person decides. */
		await settle({ kind: "review" });
		return { kind: "unnamed-row" };
	}

	const row = await hq.readRow(table, open.remoteId);
	if (row !== "missing" && "success" in row)
		return { kind: "read-failed", error: row };
	if (open.kind === "delete-row") {
		if (row === "missing") {
			await settle({ kind: "applied" });
			return null;
		}
		if (
			row.sortKey === open.before.sortKey &&
			row.digest === open.before.digest
		)
			return notYet();
		await settle({ kind: "review" });
		return { kind: "unexpected-outcome" };
	}
	/* update-row */
	if (row === "missing") {
		await settle({ kind: "review" });
		return { kind: "review", reason: "rows-changed" };
	}
	if (row.sortKey === open.sortKey && row.digest === open.digest) {
		await settle({ kind: "applied" });
		return null;
	}
	if (row.sortKey === open.before.sortKey && row.digest === open.before.digest)
		return notYet();
	await settle({ kind: "review" });
	return { kind: "unexpected-outcome" };
}

/** Read the table back whole and hold it to the ledger and to Nova's order. */
async function verify(
	input: LookupJsonPublishInput,
): Promise<
	| { kind: "verified"; remoteTableId: string; revision: string }
	| { kind: "failed"; stop: LookupJsonStop; remoteTableId: string | null }
> {
	const { hq, journal, rows } = input;
	const destination = await journal.read();
	const ledger = destination.ledger;
	if (ledger === null || destination.revision === null)
		return {
			kind: "failed",
			stop: { kind: "not-verified" },
			remoteTableId: null,
		};
	const tables = await hq.listTables();
	if ("success" in tables)
		return {
			kind: "failed",
			stop: { kind: "read-failed", error: tables },
			remoteTableId: ledger.remoteTableId,
		};
	const table = tables.find(
		(candidate) => candidate.id === ledger.remoteTableId,
	);
	const inventory =
		table &&
		table.isGlobal ===
			(destination.retainedPolicy?.global ?? input.retained?.global ?? true) &&
		lookupJsonDefinitionDigest(definitionOf(table)) === ledger.definitionDigest
			? await compareInventory(input, destination, table)
			: null;
	if (inventory?.kind === "stopped")
		return {
			kind: "failed",
			stop: inventory.stop,
			remoteTableId: ledger.remoteTableId,
		};
	const remoteRows = inventory?.rows ?? null;
	const byRow = new Map(ledger.rows.map((row) => [row.novaRowId, row]));
	const expected = rows.map((row) => {
		const held = byRow.get(row.novaRowId);
		return held === undefined || held.digest !== lookupJsonLocalRowDigest(row)
			? null
			: held;
	});
	const matches =
		table !== undefined &&
		remoteRows !== null &&
		ledger.rows.length === rows.length &&
		remoteRows.length === rows.length &&
		expected.every(
			(held, index) =>
				held !== null &&
				remoteRows[index]?.id === held.remoteId &&
				remoteRows[index]?.sortKey === held.sortKey &&
				remoteRows[index]?.digest === held.digest &&
				(index === 0 ||
					lookupJsonRowComesBefore(remoteRows[index - 1], {
						id: held.remoteId,
						sortKey: held.sortKey,
					})),
		);
	if (!matches) {
		log.error(
			"[deployment] lookup table JSON publish did not verify",
			undefined,
			{
				rows: rows.length,
				remoteRows: remoteRows?.length ?? null,
			},
		);
		return {
			kind: "failed",
			stop: { kind: "not-verified" },
			remoteTableId: ledger.remoteTableId,
		};
	}
	if (input.retained && table) {
		const stop = await input.retained.verify(table, destination.revision);
		if (stop)
			return { kind: "failed", stop, remoteTableId: ledger.remoteTableId };
	}
	if (
		!input.retained &&
		table &&
		destination.rewriteWindow?.changesExistingColumns
	) {
		const intended = input.fixtureWitness ?? inlineFixtureWitness(input);
		const restored = await hq.readFixture?.(table);
		if (restored && "success" in restored)
			return {
				kind: "failed",
				stop: { kind: "read-failed", error: restored },
				remoteTableId: ledger.remoteTableId,
			};
		if (!intended || !restored || !fixtureMatches(restored, intended))
			return {
				kind: "failed",
				stop: { kind: "not-verified" },
				remoteTableId: ledger.remoteTableId,
			};
	}
	return {
		kind: "verified",
		remoteTableId: ledger.remoteTableId,
		revision: destination.revision,
	};
}

// ── Production ───────────────────────────────────────────────────────

/** How much one whole-table read may take of CommCare HQ: per row, two passes. */
const READ_BYTES_PER_ROW = 4 * 1024;
const READ_DEADLINE_MS = 10 * 60_000;

function remoteRowOf(row: HqFixtureRow): LookupJsonRemoteRow | null {
	if (row.sortKey === undefined || row.itemAttributes === undefined)
		return null;
	const fields = Object.entries(row.fields);
	if (fields.some(([, values]) => typeof values === "string")) return null;
	return {
		id: row.id,
		sortKey: row.sortKey,
		digest: lookupJsonRowDigest({
			fields: row.fields as HqLookupJsonContent["fields"],
			itemAttributes: row.itemAttributes,
		}),
	};
}

/**
 * CommCare HQ through Nova's client: the table list, each row read in full
 * by its detail (`lookupSource.ts::streamHqLookupTable` with every detail,
 * twice over, so a table that moved while it was read is no answer), and the
 * JSON writer (`lookupJson.ts`). `expectedRows` bounds the read's work.
 */
export function hqLookupJsonPort(
	creds: CommCareCredentials,
	domain: string,
	expectedRows: number,
	cancel?: AbortSignal,
	expectedBytes = 0,
): LookupJsonHq {
	const write = <T>(
		send: (signal: AbortSignal) => Promise<HqLookupJsonWrite<T>>,
		writeBefore?: number,
	): Promise<LookupJsonWriteResult<T>> =>
		withHqRequestDeadline(
			async (signal) => {
				const access = await checkHqLookupJsonWrite(creds, domain, signal);
				if (writeBefore !== undefined && Date.now() >= writeBefore)
					return { kind: "rewrite-window-ended" };
				return access === "confirmed"
					? send(signal)
					: {
							kind: "not-applied",
							error: {
								success: false,
								status: access === "denied" ? 403 : 503,
							},
						};
			},
			HQ_LOOKUP_JSON_WRITE_DEADLINE_MS,
			cancel,
		);
	const readFixture: NonNullable<LookupJsonHq["readFixture"]> = async (
		table,
		itemAttributes,
	) => {
		const names =
			itemAttributes === undefined ? undefined : new Set(itemAttributes);
		const projected = lookupDeviceWitness();
		const witness = await readGlobalLookupRestoreWitness(creds, domain, table, {
			binding: canonicalJsonDigest(["lookup-json-publish", table.id]),
			cancel,
			...(names && {
				stageRow: (row: WorkerLookupRow) => {
					projected.observe({
						...row,
						attributes: Object.fromEntries(
							Object.entries(row.attributes).filter(([name]) =>
								names.has(name),
							),
						),
					});
				},
			}),
		});
		return names && !("success" in witness)
			? { ...witness, ...projected.finish() }
			: witness;
	};
	return {
		inventory: {
			verifyDefinition: (table) =>
				verifyHqLookupDefinition(creds, domain, table, cancel),
			count: (table) =>
				readHqLookupInventoryCount(creds, domain, table, cancel),
			async rowAt(table, position) {
				const selected = await inspectSelectedHqRowAt(
					creds,
					domain,
					table,
					position,
					cancel,
				);
				if ("success" in selected) return selected;
				try {
					return (selected.row && remoteRowOf(selected.row)) ?? HQ_LIST_MOVED;
				} finally {
					giveBackHeld("text", selected.bytes);
				}
			},
		},
		listTables: () => listHqLookupTables(creds, domain, { cancel }),
		async readRows(table, knownRowCount) {
			const rowsBound =
				Math.max(expectedRows, knownRowCount ?? 0, 1) * 2 + 1_000;
			const rows: LookupJsonRemoteRow[] = [];
			let malformed = false;
			const read = await streamHqLookupTable(
				creds,
				domain,
				table,
				{
					cancel,
					maxBytes: (rowsBound * READ_BYTES_PER_ROW + expectedBytes * 2) * 2,
					maxRequests: rowsBound * 2 + 100,
					deadlineMs: READ_DEADLINE_MS,
					stage: async (page) => {
						for (const row of page.rows) {
							const remote = remoteRowOf(row);
							if (remote === null) malformed = true;
							else rows.push(remote);
						}
						return !malformed;
					},
				},
				true,
			);
			if ("success" in read) return read;
			if (malformed || rows.length !== read.totalCount)
				return { success: false, status: 502, cause: "malformed" };
			return rows;
		},
		async readRow(table, id) {
			const read = await readSelectedLookupDetails(
				creds,
				domain,
				table,
				[id],
				HQ_LOOKUP_DETAIL_MAX_BYTES,
				cancel,
			);
			if ("success" in read)
				return read.status === 404 && !read.edgeRefusal ? "missing" : read;
			try {
				const [row] = read.rows;
				const remote = row === undefined ? null : remoteRowOf(row);
				return remote ?? { success: false, status: 502, cause: "malformed" };
			} finally {
				giveBackHeld("text", read.bytes);
			}
		},
		createTable: (definition, writeBefore) =>
			write(
				(signal) => createHqLookupTableJson(creds, domain, definition, signal),
				writeBefore,
			),
		readFixture,
		updateDefinition: (tableId, definition, writeBefore) =>
			write(
				(signal) =>
					updateHqLookupTableJson(creds, domain, tableId, definition, signal),
				writeBefore,
			),
		updateDistribution: (tableId, tag, isGlobal, writeBefore) =>
			write(
				(signal) =>
					updateHqLookupMetadata(
						creds,
						domain,
						tableId,
						tag,
						{ isGlobal },
						signal,
					),
				writeBefore,
			),
		updateRetainedAttributes: (tableId, definition, writeBefore) =>
			write(
				(signal) =>
					updateHqLookupMetadata(
						creds,
						domain,
						tableId,
						definition.tag,
						{ itemAttributes: definition.itemAttributes },
						signal,
					),
				writeBefore,
			),
		createRow: (tableId, row, writeBefore) =>
			write(
				(signal) => createHqLookupRowJson(creds, domain, tableId, row, signal),
				writeBefore,
			),
		updateRow: (tableId, rowId, row, writeBefore) =>
			write(
				(signal) =>
					updateHqLookupRowJson(creds, domain, tableId, rowId, row, signal),
				writeBefore,
			),
		deleteRow: (rowId, writeBefore) =>
			write(
				(signal) => deleteHqLookupRowJson(creds, domain, rowId, signal),
				writeBefore,
			),
	};
}
