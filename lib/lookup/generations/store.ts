import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { sql, type Transaction } from "kysely";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { LookupError } from "../errors";
import {
	holdManagedTableReview,
	type ManagedLookupContent,
	type ManagedTableReviewed,
	refreshManagedLookupTableInTransaction,
} from "../managed";
import {
	advanceLookupProjectRevision,
	lookupTableRevisions,
	notifyCommittedLookupMutation,
	updateLockedLookupTable,
} from "../writerTransaction";
import {
	availableBulkSlot,
	lockLookupBudget,
	lookupStorageRefusal,
} from "./budget";
import { reclaimLookupStorageBatch } from "./recovery";
import {
	type InventoryRow,
	inventoryChunks,
	inventoryRowId,
	measureInventoryRow,
} from "./row";
import {
	handBackInventoryScope,
	type InventoryAccess,
	lockInventoryScope,
	sourceChanged,
	transferInventoryScope,
} from "./scope";

interface StoredGeneration {
	id: string;
	state: "staging" | "paused" | "complete" | "retired";
	scope_digest: string;
	expected_revision: string;
	definition_digest: string;
	through_digest: string;
	next_ordinal: string;
	observed_count: string | null;
	verified_ordinal: string;
	source_revision: unknown;
	payload_bytes: string;
	started_at: Date;
}

export interface InventoryRun {
	access: InventoryAccess;
	id: string;
	scopeDigest: string;
	generationScope: string;
	runnerId: string;
	definitionDigest: string;
	canonicalDefinition: string;
	transferReview?: ManagedTableReviewed;
	handBackReview?: ManagedTableReviewed;
	workbookAttempt?: true;
}

const stagedConflict = () =>
	new LookupError(
		"conflict",
		"This refresh no longer has a matching source snapshot. You can start it again.",
	);

export async function beginInventory(
	access: InventoryAccess,
	source: {
		connectionEpoch: string;
		definitionDigest: string;
		canonicalDefinition: string;
		reconcileDefinition?: true;
		transferReview?: ManagedTableReviewed;
		handBackReview?: ManagedTableReviewed;
		server: string;
		domain: string;
		remoteId: string;
		workbookAttempt?: {
			uploadId: string;
			attempt: string;
			runnerId: string;
			reviewExpires: Date;
		};
	},
) {
	const { scope, tableId } = access;
	const runnerId = randomUUID();
	return withAppTx(async (tx) => {
		const locked = await lockInventoryScope(
			tx,
			access,
			source.handBackReview
				? "hand-back"
				: source.transferReview
					? "transfer"
					: "read",
		);
		const review = source.handBackReview ?? source.transferReview;
		if (review) await holdManagedTableReview(tx, locked.table, review);
		if (
			locked.connectionEpoch !== source.connectionEpoch ||
			locked.origin.server !== source.server ||
			locked.origin.domain !== source.domain ||
			locked.origin.remoteId !== source.remoteId ||
			(!source.reconcileDefinition &&
				locked.table.hq_canonical?.definitionDigest !==
					source.canonicalDefinition)
		)
			return sourceChanged();
		const budget = await lockLookupBudget(tx, scope.projectId);
		const workbook = source.workbookAttempt;
		if (access.reviewedDestination && !workbook) throw stagedConflict();
		// Workbook attempts keep their own progress until the verified promotion.
		const generationScope = workbook
			? canonicalJsonDigest([
					"lookup-workbook-recovery",
					locked.scopeDigest,
					workbook.uploadId,
				])
			: source.handBackReview
				? handBackInventoryScope(locked.scopeDigest)
				: source.transferReview
					? transferInventoryScope(locked.scopeDigest)
					: locked.scopeDigest;
		await sql`UPDATE lookup_generations SET state='paused' WHERE project_id=${scope.projectId} AND state='staging' AND lease_until<=clock_timestamp()`.execute(
			tx,
		);
		await sql`UPDATE lookup_generations SET state='retired' WHERE project_id=${scope.projectId} AND state IN ('staging','paused')
			AND (expires_at<=clock_timestamp() OR (table_id=${tableId} AND actor_id=${scope.actorId} AND
				scope_digest=${generationScope}
				AND (definition_digest<>${source.definitionDigest} OR expected_revision<>${locked.revision})))`.execute(
			tx,
		);
		const match =
			await sql<StoredGeneration>`SELECT * FROM lookup_generations WHERE project_id=${scope.projectId}
			AND table_id=${tableId} AND actor_id=${scope.actorId} AND scope_digest=${generationScope}
			AND state IN ('staging','paused') FOR UPDATE`.execute(tx);
		let gen: StoredGeneration | undefined = match.rows[0];
		if (gen?.state === "staging")
			throw new LookupError(
				"conflict",
				"This refresh is already running. Its progress is available in Project data.",
			);
		let workbookExpiry: Date | undefined;
		let workbookLease: Date | undefined;
		if (workbook) {
			// Recovery reads and stages under the already reserved workbook job.
			// The shared UUID makes it one job in the Project budget.
			const held = await sql<{
				deadline: Date;
				lease: Date;
			}>`SELECT least(u.expires_at,${workbook.reviewExpires}::timestamptz) AS deadline,
				least(u.expires_at,r.expires_at,${workbook.reviewExpires}::timestamptz) AS lease
				FROM lookup_workbook_uploads u
				JOIN lookup_bulk_reservations r ON r.project_id=u.project_id AND r.actor_id=u.actor_id
					AND r.object_id=u.owner_observation_id AND r.binding=u.binding
				WHERE u.project_id=${scope.projectId} AND u.table_id=${tableId} AND u.actor_id=${scope.actorId}
				AND u.id=${workbook.uploadId} AND u.owner_observation_id=${workbook.attempt}
				AND u.owner_observation_runner=${workbook.runnerId}
				AND least(u.expires_at,r.expires_at,${workbook.reviewExpires}::timestamptz)>clock_timestamp()
				AND r.state='working' AND r.kind='import'`.execute(tx);
			workbookExpiry = held.rows[0]?.deadline;
			workbookLease = held.rows[0]?.lease;
			if (!workbookExpiry || !workbookLease) throw stagedConflict();
			if (gen?.id === workbook.attempt) {
				await sql`UPDATE lookup_generations SET state='staging',runner_id=${runnerId},
					lease_until=${workbookLease},expires_at=${workbookExpiry} WHERE project_id=${scope.projectId}
					AND table_id=${tableId} AND id=${gen.id}`.execute(tx);
			} else if (gen) {
				// Any old prefix came from a different verification attempt.
				await sql`UPDATE lookup_generations SET state='retired' WHERE project_id=${scope.projectId}
					AND table_id=${tableId} AND id=${gen.id}`.execute(tx);
				gen = undefined;
			}
		} else if (!gen || gen.state === "paused") {
			await availableBulkSlot(tx, scope.projectId, budget.bulk_slots);
			if (gen) {
				await sql`UPDATE lookup_generations SET state='staging',runner_id=${runnerId},lease_until=clock_timestamp()+interval '5 minutes' WHERE project_id=${scope.projectId} AND table_id=${tableId} AND id=${gen.id}`.execute(
					tx,
				);
			}
		}
		if (!gen) {
			if (workbook) {
				const superseded = await sql`SELECT 1 FROM lookup_generations
					WHERE project_id=${scope.projectId} AND table_id=${tableId}
					AND id=${workbook.attempt}`.execute(tx);
				if (superseded.rows.length) return sourceChanged();
			}
			const startDigest = createHash("sha256")
				.update(source.definitionDigest)
				.update("\n")
				.digest("hex");
			const inserted =
				await sql<StoredGeneration>`INSERT INTO lookup_generations
				(project_id,table_id,id,actor_id,scope_digest,expected_revision,definition_digest,through_digest,state,runner_id,lease_until,expires_at)
				VALUES(${scope.projectId},${tableId},${workbook?.attempt ?? sql`DEFAULT`},${scope.actorId},${generationScope},${locked.revision},${source.definitionDigest},${startDigest},'staging',${runnerId},${workbookLease ?? sql`clock_timestamp()+interval '5 minutes'`},${workbookExpiry ?? sql`clock_timestamp()+interval '24 hours'`}) RETURNING *`.execute(
					tx,
				);
			gen = inserted.rows[0];
		}
		return {
			run: {
				access,
				id: gen.id,
				runnerId,
				scopeDigest: locked.scopeDigest,
				generationScope,
				definitionDigest: source.definitionDigest,
				canonicalDefinition: source.canonicalDefinition,
				transferReview: source.transferReview,
				handBackReview: source.handBackReview,
				workbookAttempt: workbook ? true : undefined,
			} satisfies InventoryRun,
			checkpoint: {
				offset: Number(gen.next_ordinal),
				throughDigest: gen.through_digest,
			},
			verification: {
				total: gen.observed_count === null ? null : Number(gen.observed_count),
				offset: Number(gen.verified_ordinal),
				sourceRevision: gen.source_revision,
			},
		};
	});
}

async function lockedRun(tx: Transaction<AppDatabase>, run: InventoryRun) {
	const { access } = run;
	const { scope, tableId } = access;
	const locked = await lockInventoryScope(
		tx,
		access,
		run.handBackReview ? "hand-back" : run.transferReview ? "transfer" : "read",
	);
	if (locked.scopeDigest !== run.scopeDigest) return sourceChanged();
	const record =
		await sql<StoredGeneration>`SELECT * FROM lookup_generations WHERE project_id=${scope.projectId} AND table_id=${tableId}
		AND id=${run.id} AND actor_id=${scope.actorId} AND scope_digest=${run.generationScope} AND definition_digest=${run.definitionDigest}
		AND state='staging' AND runner_id=${run.runnerId} AND lease_until>clock_timestamp() AND expires_at>clock_timestamp() FOR UPDATE`.execute(
			tx,
		);
	const gen = record.rows[0];
	if (!gen || gen.expected_revision !== locked.revision) return sourceChanged();
	return { locked, gen };
}

export async function readStagedInventoryPage(
	run: InventoryRun,
	ordinal: number,
) {
	const { scope, tableId } = run.access;
	return withAppTx(async (tx) => {
		const { gen } = await lockedRun(tx, run);
		if (
			!Number.isSafeInteger(ordinal) ||
			ordinal < 0 ||
			ordinal >= Number(gen.next_ordinal)
		)
			throw stagedConflict();
		const result = await sql<{ ordinal: string; body: Buffer }>`
			WITH candidates AS (
				SELECT ordinal,byte_length FROM lookup_generation_rows
				WHERE project_id=${scope.projectId} AND table_id=${tableId}
				AND generation_id=${run.id} AND ordinal>=${ordinal}
				ORDER BY ordinal LIMIT 128
			), selected AS (
				SELECT ordinal, sum(byte_length) OVER (ORDER BY ordinal) AS through FROM candidates
			)
			SELECT c.ordinal, string_agg(b.body,''::bytea ORDER BY c.byte_offset) AS body
			FROM selected s JOIN lookup_generation_chunks c
				ON c.project_id=${scope.projectId} AND c.table_id=${tableId}
				AND c.generation_id=${run.id} AND c.ordinal=s.ordinal
			JOIN lookup_generation_blobs b ON b.project_id=c.project_id AND b.id=c.blob_id
			WHERE s.ordinal=${ordinal} OR s.through<=2097152
			GROUP BY c.ordinal ORDER BY c.ordinal`.execute(tx);
		return result.rows.map((row, index): InventoryRow => {
			if (Number(row.ordinal) !== ordinal + index) throw stagedConflict();
			return JSON.parse(row.body.toString("utf8"));
		});
	});
}

export async function stageInventoryPage(
	run: InventoryRun,
	page: {
		start: number;
		offset: number;
		throughDigest: string;
		rows: readonly InventoryRow[];
		observedCount?: number;
	},
) {
	const { scope, tableId } = run.access;
	if (
		!Number.isSafeInteger(page.start) ||
		page.start < 0 ||
		page.offset !== page.start + page.rows.length ||
		!page.rows.length ||
		(page.observedCount !== undefined &&
			(!Number.isSafeInteger(page.observedCount) ||
				page.observedCount < page.offset)) ||
		!/^[a-f0-9]{64}$/.test(page.throughDigest)
	)
		throw stagedConflict();
	const measures = page.rows.map(measureInventoryRow);
	const pageDigest = canonicalJsonDigest(measures);
	try {
		await withAppTx(async (tx) => {
			const { locked, gen } = await lockedRun(tx, run);
			if (
				page.observedCount !== undefined &&
				gen.observed_count !== null &&
				Number(gen.observed_count) !== page.observedCount
			)
				throw stagedConflict();
			const prior = await sql<{
				end_ordinal: string;
				page_digest: string;
				through_digest: string;
			}>`SELECT end_ordinal,page_digest,through_digest FROM lookup_generation_pages
				WHERE project_id=${scope.projectId} AND table_id=${tableId} AND generation_id=${run.id} AND first_ordinal=${page.start}`.execute(
				tx,
			);
			const receipt = prior.rows[0];
			if (receipt) {
				if (
					Number(receipt.end_ordinal) !== page.offset ||
					receipt.page_digest !== pageDigest ||
					receipt.through_digest !== page.throughDigest
				)
					throw stagedConflict();
				return;
			}
			if (Number(gen.next_ordinal) !== page.start) throw stagedConflict();
			const measuredBytes = measures.reduce((sum, m) => sum + m.bytes, 0);
			// SQL admits new physical bytes (including each metadata row) under this
			// lock. A byte-identical blob already charged to this Project is reused.
			await lockLookupBudget(tx, scope.projectId);
			for (const [index, row] of page.rows.entries()) {
				const ordinal = page.start + index;
				const inserted =
					await sql`INSERT INTO lookup_generation_rows(project_id,table_id,generation_id,ordinal,source_id,row_id,byte_length,content_digest)
					VALUES(${scope.projectId},${tableId},${run.id},${ordinal},${row.sourceId},coalesce((SELECT id FROM lookup_rows WHERE project_id=${scope.projectId} AND table_id=${tableId} AND hq_row_id=${row.sourceId}),
							(SELECT j.row_id FROM lookup_json_destination_rows j JOIN lookup_json_destinations d USING (project_id,server,domain,table_id)
							 WHERE j.project_id=${scope.projectId} AND j.table_id=${tableId} AND j.server=${locked.origin.server}
							 AND j.domain=${locked.origin.domain} AND d.remote_table_id=${locked.origin.remoteId} AND j.remote_row_id=${row.sourceId}),
							${inventoryRowId(tableId, row.sourceId, [locked.origin.server, locked.origin.domain, locked.origin.remoteId])}::uuid),${measures[index].bytes},${measures[index].digest})
					ON CONFLICT DO NOTHING RETURNING ordinal`.execute(tx);
				if (!inserted.rows.length) throw stagedConflict();
				let offset = 0;
				const parts: ReturnType<typeof sql>[] = [];
				const bodies: ReturnType<typeof sql>[] = [];
				const flush = async () => {
					if (!parts.length) return;
					await sql`INSERT INTO lookup_generation_blobs(project_id,id,body) VALUES ${sql.join(bodies)} ON CONFLICT DO NOTHING`.execute(
						tx,
					);
					await sql`INSERT INTO lookup_generation_chunks(project_id,table_id,generation_id,ordinal,byte_offset,blob_id) VALUES ${sql.join(parts)}`.execute(
						tx,
					);
					parts.length = 0;
					bodies.length = 0;
				};
				for (const chunk of inventoryChunks(row)) {
					const digest = createHash("sha256").update(chunk).digest("hex");
					bodies.push(sql`(${scope.projectId},${digest},${chunk})`);
					parts.push(
						sql`(${scope.projectId},${tableId},${run.id},${ordinal},${offset},${digest})`,
					);
					offset += chunk.length;
					if (parts.length >= 16) await flush();
				}
				await flush();
			}
			await sql`INSERT INTO lookup_generation_pages(project_id,table_id,generation_id,first_ordinal,end_ordinal,page_digest,through_digest)
				VALUES(${scope.projectId},${tableId},${run.id},${page.start},${page.offset},${pageDigest},${page.throughDigest})`.execute(
				tx,
			);
			await sql`UPDATE lookup_generations SET next_ordinal=${page.offset},through_digest=${page.throughDigest},payload_bytes=payload_bytes+${measuredBytes},
				observed_count=coalesce(observed_count,${page.observedCount ?? null}::bigint)
				WHERE project_id=${scope.projectId} AND table_id=${tableId} AND id=${run.id}`.execute(
				tx,
			);
		});
	} catch (err) {
		throw lookupStorageRefusal(err) ?? err;
	}
}

/** Compare the next independently read native rows with the immutable
 * staged rows. Once recorded, retries continue with the next ordinal. */
export async function verifyInventoryPage(
	run: InventoryRun,
	start: number,
	rows: readonly InventoryRow[],
	total: number,
) {
	const { scope, tableId } = run.access;
	return withAppTx(async (tx) => {
		const { gen } = await lockedRun(tx, run);
		const offset = start + rows.length;
		if (
			Number(gen.verified_ordinal) !== start ||
			Number(gen.next_ordinal) !== total ||
			Number(gen.observed_count) !== total ||
			offset > total
		)
			return false;
		const stored = await sql<{
			content_digest: string | null;
		}>`SELECT content_digest
			FROM lookup_generation_rows WHERE project_id=${scope.projectId} AND table_id=${tableId}
			AND generation_id=${run.id} AND ordinal>=${start} AND ordinal<${offset}
			ORDER BY ordinal`.execute(tx);
		if (
			stored.rows.length !== rows.length ||
			rows.some(
				(row, index) =>
					measureInventoryRow(row).digest !==
					stored.rows[index]?.content_digest,
			)
		)
			return false;
		await sql`UPDATE lookup_generations SET verified_ordinal=${offset}
			WHERE project_id=${scope.projectId} AND table_id=${tableId} AND id=${run.id}`.execute(
			tx,
		);
		return true;
	});
}

/** The ordinary generation and any pending readers use the established
 * full ordered digest, computed locally from rows both native passes checked. */
export async function sealExactInventory(
	run: InventoryRun,
	total: number,
	throughDigest: string,
) {
	const { scope, tableId } = run.access;
	return withAppTx(async (tx) => {
		const { gen } = await lockedRun(tx, run);
		if (
			Number(gen.verified_ordinal) !== total ||
			Number(gen.next_ordinal) !== total ||
			Number(gen.observed_count) !== total ||
			!/^[a-f0-9]{64}$/.test(throughDigest)
		)
			throw stagedConflict();
		await sql`UPDATE lookup_generations SET through_digest=${throughDigest}, observed_count=${total}
			WHERE project_id=${scope.projectId} AND table_id=${tableId} AND id=${run.id}`.execute(
			tx,
		);
	});
}

export async function promoteInventory(
	run: InventoryRun,
	witness: {
		definitionDigest: string;
		throughDigest: string;
		offset: number;
		totalCount: number;
	},
	canonical: Readonly<Record<string, unknown>>,
	definition?: ManagedLookupContent,
	beforePromote?: (tx: Transaction<AppDatabase>) => Promise<void>,
) {
	// A destination review may stage evidence for comparison only.
	if (run.access.reviewedDestination) throw stagedConflict();
	const { scope, tableId } = run.access;
	return withAppTx(async (tx) => {
		const { locked, gen } = await lockedRun(tx, run);
		if (
			(locked.table.hq_canonical?.definitionDigest !==
				run.canonicalDefinition &&
				!definition) ||
			canonical.definitionDigest !== run.canonicalDefinition ||
			witness.definitionDigest !== gen.definition_digest ||
			witness.throughDigest !== gen.through_digest ||
			witness.offset !== witness.totalCount ||
			witness.offset !== Number(gen.next_ordinal)
		)
			throw stagedConflict();
		const review = run.handBackReview ?? run.transferReview;
		if (review) await holdManagedTableReview(tx, locked.table, review);
		if (run.handBackReview && !definition) throw stagedConflict();
		await beforePromote?.(tx);
		if (
			!run.handBackReview &&
			locked.table.active_generation_id &&
			locked.table.hq_canonical?.digest === canonical.digest &&
			canonicalJsonDigest(locked.table.hq_canonical?.source ?? null) ===
				canonicalJsonDigest(canonical.source ?? null)
		) {
			const identical =
				await sql`SELECT 1 FROM lookup_generations WHERE project_id=${scope.projectId} AND table_id=${tableId}
				AND id=${locked.table.active_generation_id} AND state='complete' AND through_digest=${witness.throughDigest}
				AND scope_digest=${run.scopeDigest} AND definition_digest=${witness.definitionDigest} AND next_ordinal=${witness.offset}`.execute(
					tx,
				);
			if (identical.rows.length) {
				await sql`UPDATE lookup_generations SET state='retired' WHERE project_id=${scope.projectId} AND table_id=${tableId} AND id=${run.id}`.execute(
					tx,
				);
				await updateLockedLookupTable(tx, scope.projectId, tableId, {
					hq_refreshed_at: gen.started_at,
					hq_refreshed_by: scope.actorId,
				});
				return {
					...lookupTableRevisions(locked.table),
					changed: "nothing" as const,
					addedColumns: [],
					removedColumns: [],
					keptGoneColumns: [],
				};
			}
		}
		if (locked.table.active_generation_id) {
			await sql`UPDATE lookup_generations SET state='retired' WHERE project_id=${scope.projectId} AND table_id=${tableId} AND id=${locked.table.active_generation_id}`.execute(
				tx,
			);
		}
		await sql`UPDATE lookup_generations SET state='complete',scope_digest=${run.scopeDigest}
			WHERE project_id=${scope.projectId} AND table_id=${tableId} AND id=${run.id}`.execute(
			tx,
		);
		if (definition) {
			const receipt = await refreshManagedLookupTableInTransaction(
				tx,
				locked.authority,
				{
					...(run.handBackReview
						? { mode: "adopt" as const, reviewed: run.handBackReview }
						: { mode: "refresh" as const }),
					tableId,
					content: definition,
					origin: { ...locked.origin, canonical },
					at: gen.started_at,
					olderReadYields: false,
					verifiedGeneration: {
						id: run.id,
						count: witness.totalCount,
						bytes: gen.payload_bytes,
					},
				},
			);
			await retireSupersededInventory(
				tx,
				scope.projectId,
				tableId,
				receipt.tableRevision,
			);
			return receipt;
		}
		const revision = await advanceLookupProjectRevision(tx, scope.projectId);
		const table = await updateLockedLookupTable(tx, scope.projectId, tableId, {
			active_generation_id: run.id,
			rows_revision: revision,
			row_count: witness.totalCount,
			data_bytes: gen.payload_bytes,
			hq_canonical: JSON.stringify(canonical),
			hq_refreshed_at: gen.started_at,
			hq_refreshed_by: scope.actorId,
			updated_at: new Date(),
			updated_by: scope.actorId,
		});
		await retireSupersededInventory(tx, scope.projectId, tableId, revision);
		await notifyCommittedLookupMutation(tx, scope.projectId, revision);
		return {
			...lookupTableRevisions(table),
			changed: "rows" as const,
			addedColumns: [],
			removedColumns: [],
			keptGoneColumns: [],
		};
	});
}

async function retireSupersededInventory(
	tx: Transaction<AppDatabase>,
	projectId: string,
	tableId: string,
	revision: string,
) {
	await sql`UPDATE lookup_generations SET state='retired' WHERE project_id=${projectId}
		AND table_id=${tableId} AND state IN ('staging','paused') AND expected_revision<>${revision}`.execute(
		tx,
	);
}

/** Only the incomplete generation an actor admitted can be cancelled. Old range
 * calls must name the currently visible generation to acquire bytes. */
export async function cancelInventory(
	access: InventoryAccess,
	id?: string,
	handBack = false,
) {
	return withAppTx(async (tx) => {
		const locked = await lockInventoryScope(
			tx,
			access,
			handBack ? "hand-back" : "read",
		);
		const { scope, tableId } = access;
		const scopeDigest = handBack
			? handBackInventoryScope(locked.scopeDigest)
			: locked.scopeDigest;
		const retired =
			await sql`UPDATE lookup_generations SET state='retired' WHERE project_id=${scope.projectId} AND table_id=${tableId}
			AND scope_digest IN (${scopeDigest}, ${transferInventoryScope(scopeDigest)})
			AND actor_id=${scope.actorId}
			AND state IN ('staging','paused') ${id ? sql`AND id=${id}` : sql``}`.execute(
				tx,
			);
		if (handBack && id && retired.numAffectedRows === BigInt(1))
			await reclaimLookupStorageBatch(tx, scope.projectId, {
				tableId,
				generationId: id,
			});
	});
}

export async function holdInventorySourceRevision(
	run: InventoryRun,
	cursor: unknown,
) {
	await withAppTx(async (tx) => {
		await lockedRun(tx, run);
		const { scope, tableId } = run.access;
		const updated =
			await sql`UPDATE lookup_generations SET source_revision=${JSON.stringify(cursor)}::jsonb
			WHERE project_id=${scope.projectId} AND table_id=${tableId} AND id=${run.id}
			AND next_ordinal=0 AND source_revision IS NULL`.execute(tx);
		if (updated.numAffectedRows !== BigInt(1)) throw stagedConflict();
	});
}

export async function checkInventoryRun(run: InventoryRun) {
	await withAppTx(async (tx) => {
		await lockedRun(tx, run);
		if (run.workbookAttempt) return;
		const { scope, tableId } = run.access;
		await sql`UPDATE lookup_generations SET lease_until=clock_timestamp()+interval '5 minutes' WHERE project_id=${scope.projectId}
			AND table_id=${tableId} AND id=${run.id}`.execute(tx);
	});
}

/** A failed stream may release only its own work slot. This private transition
 * never grants a read, refunds a byte, or changes the visible table. */
export async function pauseInventory(run: InventoryRun) {
	const { scope, tableId } = run.access;
	await withAppTx(async (tx) => {
		await sql`UPDATE lookup_generations SET state='paused' WHERE project_id=${scope.projectId} AND table_id=${tableId}
			AND id=${run.id} AND actor_id=${scope.actorId} AND scope_digest=${run.generationScope} AND runner_id=${run.runnerId} AND state='staging'`.execute(
			tx,
		);
	});
}
