import "server-only";

import { randomUUID } from "node:crypto";
import { sql, type Transaction } from "kysely";
import {
	lockProjectDataGrant,
	type ProjectDataGrant,
} from "@/lib/auth/dataGrant";
import { NOVA_MCP_FLOOR_SCOPES } from "@/lib/auth-public";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import type { RandomAccessBytes } from "@/lib/media/randomAccess";
import { RUNTIME_CAPABILITIES } from "@/lib/runtimeCapabilities";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { LookupError } from "../errors";
import {
	confirmBulkObject,
	holdBulkWork,
	lockLookupBudget,
	lookupStorageRefusal,
	markBulkObjectDeleting,
	refundDeletedBulkObject,
	reserveBulkObject,
	settleLookupSqlBytes,
} from "../generations/budget";
import type { LookupScope } from "../types";
import { authorizeLookupWriteInTransaction } from "../writerTransaction";
import { lookupWorkbookPartBytes } from "./limits";
import { reclaimWorkbookOwnerDirectoryPage } from "./ownerDirectory";

export type WorkbookAccess = {
	scope: LookupScope;
	grant: ProjectDataGrant;
	tableId: LookupTableId;
	purpose: "source" | "takeover" | "publish";
	review: string;
	requireReview: (tx: Transaction<AppDatabase>) => Promise<boolean>;
	observation?: { uploadId: string; attempt: string; runnerId: string };
};
const workbookUnavailable = () =>
	new LookupError(
		"not_found",
		"This workbook is no longer available for this review. You can reopen the review and choose the file again.",
	);

async function workbookUploadBinding(
	tx: Transaction<AppDatabase>,
	access: WorkbookAccess,
) {
	const { scope, grant, purpose, tableId } = access;
	await authorizeLookupWriteInTransaction(
		tx,
		scope,
		purpose === "takeover" ? "delete" : "edit",
	);
	const grantKey = await lockProjectDataGrant(tx, scope.actorId, grant, [
		...NOVA_MCP_FLOOR_SCOPES,
		...(purpose === "publish" ? [] : ["nova.hq.import"]),
		...(purpose === "source" ? [] : ["nova.hq.write"]),
	]);
	return canonicalJsonDigest([
		"hq-selected-workbook",
		tableId,
		purpose,
		access.review,
		grantKey,
	]);
}

async function authorizeWorkbookUpload(
	tx: Transaction<AppDatabase>,
	access: WorkbookAccess,
) {
	const binding = await workbookUploadBinding(tx, access);
	if (!(await access.requireReview(tx))) throw workbookUnavailable();
	return binding;
}

type Upload = {
	id: string;
	bytes: string;
	next_byte: string;
	binding: string;
	expires_at: Date;
	owner_observation_id: string | null;
	inventory_rechecked: number | null;
	inventory_recheck_digest: string | null;
	inventory_recovery_expires_at: Date | null;
	inventory_recovery_review: string | null;
};

async function lockedUpload(
	tx: Transaction<AppDatabase>,
	access: WorkbookAccess,
	id: string,
	mode: "read" | "append",
) {
	const binding = await authorizeWorkbookUpload(tx, access);
	const { projectId, actorId } = access.scope;
	const observation = access.observation;
	if (observation && observation.uploadId !== id) throw workbookUnavailable();
	const row = await sql<Upload>`
		SELECT id,bytes,next_byte,binding,expires_at,owner_observation_id,
			inventory_rechecked,inventory_recheck_digest,inventory_recovery_expires_at,inventory_recovery_review
		FROM lookup_workbook_uploads
		WHERE project_id=${projectId} AND actor_id=${actorId} AND table_id=${access.tableId}
		AND id=${id} AND binding=${binding} AND expires_at>clock_timestamp()
		${
			observation
				? sql`AND owner_observation_id=${observation.attempt} AND owner_observation_runner=${observation.runnerId}`
				: sql``
		}
		${mode === "read" ? sql`FOR SHARE` : sql`FOR UPDATE`}
	`.execute(tx);
	if (!row.rows[0]) throw workbookUnavailable();
	return row.rows[0];
}

/** An elapsed download window can only be used with its already confirmed bytes. */
export async function lookupWorkbookRecoveryIsConfirmed(
	tx: Transaction<AppDatabase>,
	access: WorkbookAccess,
	id: string,
) {
	const binding = await workbookUploadBinding(tx, access);
	const { projectId, actorId } = access.scope;
	const result = await sql`SELECT 1 FROM lookup_workbook_uploads
		WHERE project_id=${projectId} AND actor_id=${actorId} AND table_id=${access.tableId}
		AND id=${id} AND binding=${binding} AND next_byte=bytes
		AND inventory_recovery_expires_at>clock_timestamp() AND expires_at>clock_timestamp()`.execute(
		tx,
	);
	return result.rows.length === 1;
}

/** Keep an explicitly confirmed file open across HQ rate windows. Retain
 * its original directory and restore proofs. The window is shorter than
 * the pinned HQ sync-log retention and never renews from an expired review. */
export async function beginOrResumeWorkbookRecovery(
	access: WorkbookAccess,
	id: string,
	openingExpires: number,
	directoryIds: readonly string[],
) {
	return withAppTx(async (tx) => {
		const upload = await lockedUpload(tx, access, id, "append");
		if (
			(access.purpose !== "source" && access.purpose !== "takeover") ||
			upload.next_byte !== upload.bytes
		)
			throw workbookUnavailable();
		if (
			upload.inventory_recovery_expires_at &&
			upload.inventory_recovery_review
		)
			return upload.inventory_recovery_expires_at;
		if (!upload.inventory_recovery_expires_at && Date.now() >= openingExpires)
			throw workbookUnavailable();
		const { projectId, actorId } = access.scope;
		const snapshots = [...new Set(directoryIds)];
		await lockLookupBudget(tx, projectId);
		const tokenBytes = Buffer.byteLength(access.review);
		await settleLookupSqlBytes(tx, projectId, tokenBytes);
		const extended = await sql<{
			deadline: Date;
		}>`UPDATE lookup_workbook_uploads
			SET inventory_recovery_expires_at=coalesce(inventory_recovery_expires_at,statement_timestamp()+interval '30 days'),
				expires_at=coalesce(inventory_recovery_expires_at,statement_timestamp()+interval '30 days'),
				inventory_recovery_review=${access.review}
			WHERE project_id=${projectId} AND id=${id}
			RETURNING inventory_recovery_expires_at AS deadline`.execute(tx);
		const deadline = extended.rows[0]?.deadline;
		if (!deadline) throw workbookUnavailable();
		const reserved =
			await sql`UPDATE lookup_bulk_reservations SET expires_at=${deadline},bytes=bytes+${tokenBytes}
			WHERE project_id=${projectId} AND actor_id=${actorId}
			AND object_id=${id} AND binding=${upload.binding}`.execute(tx);
		if (reserved.numAffectedRows !== BigInt(1)) throw workbookUnavailable();
		if (snapshots.length) {
			const kept = await sql`UPDATE lookup_workbook_owner_directory_snapshots
				SET expires_at=greatest(expires_at,${deadline})
				WHERE project_id=${projectId} AND actor_id=${actorId} AND table_id=${access.tableId}
				AND id=ANY(${snapshots}::uuid[]) AND expires_at>clock_timestamp()`.execute(
				tx,
			);
			if (kept.numAffectedRows !== BigInt(snapshots.length))
				throw workbookUnavailable();
		}
		return deadline;
	});
}

/** Verify the signed review and current grant before handing one of these
 * private handles to the actor who started the check. */
export async function sourceRecoveryHandles(
	tx: Transaction<AppDatabase>,
	access: { scope: LookupScope; tableId: LookupTableId },
	after?: { deadline: string; uploadId: string },
) {
	const { projectId, actorId } = access.scope;
	const result = await sql<{
		uploadId: string;
		review: string;
		deadline: string;
	}>`
		SELECT id AS "uploadId",inventory_recovery_review AS review,inventory_recovery_expires_at::text AS deadline
		FROM lookup_workbook_uploads
		WHERE project_id=${projectId} AND actor_id=${actorId} AND table_id=${access.tableId}
		AND inventory_recovery_review IS NOT NULL AND inventory_recovery_expires_at>clock_timestamp()
		AND expires_at>clock_timestamp()
		${after ? sql`AND (inventory_recovery_expires_at,id)<(${after.deadline}::timestamptz,${after.uploadId}::uuid)` : sql``}
		ORDER BY inventory_recovery_expires_at DESC,id DESC LIMIT 8`.execute(tx);
	return result.rows;
}

export async function boundWorkbookHandBackProgress(
	tx: Transaction<AppDatabase>,
	access: WorkbookAccess,
	id: string,
) {
	const binding = await workbookUploadBinding(tx, access);
	const { projectId, actorId } = access.scope;
	const pending = await sql<{
		rows_read: string;
		deadline: Date;
		running: boolean;
	}>`
		SELECT coalesce(g.next_ordinal,0) AS rows_read, u.inventory_recovery_expires_at AS deadline,
			coalesce(g.state='staging' AND g.lease_until>clock_timestamp(),false) OR EXISTS (
				SELECT 1 FROM lookup_bulk_reservations b WHERE b.project_id=u.project_id
					AND b.object_id=u.owner_observation_id AND b.state='working' AND b.expires_at>clock_timestamp()
			) AS running
		FROM lookup_workbook_uploads u LEFT JOIN lookup_generations g
			ON g.project_id=u.project_id AND g.table_id=u.table_id AND g.id=u.owner_observation_id
		WHERE u.project_id=${projectId} AND u.actor_id=${actorId} AND u.table_id=${access.tableId}
			AND u.id=${id} AND u.binding=${binding} AND u.inventory_recovery_expires_at>clock_timestamp()
			AND u.expires_at>clock_timestamp()`.execute(tx);
	return pending.rows[0];
}

export async function finishWorkbookRecovery(
	tx: Transaction<AppDatabase>,
	access: WorkbookAccess,
	id: string,
	attempt: string,
) {
	const upload = await lockedUpload(tx, access, id, "append");
	if (
		upload.owner_observation_id !== attempt ||
		!upload.inventory_recovery_review
	)
		throw workbookUnavailable();
	const { projectId, actorId } = access.scope;
	const reviewBytes = Buffer.byteLength(upload.inventory_recovery_review);
	await lockLookupBudget(tx, projectId);
	await settleLookupSqlBytes(tx, projectId, -reviewBytes);
	const saved = await sql`UPDATE lookup_bulk_reservations
		SET bytes=bytes-${reviewBytes},expires_at=clock_timestamp()
		WHERE project_id=${projectId} AND actor_id=${actorId} AND object_id=${id} AND binding=${upload.binding}`.execute(
		tx,
	);
	if (saved.numAffectedRows !== BigInt(1)) throw workbookUnavailable();
	// The completed archive can now be reclaimed by the normal file cleanup.
	await sql`UPDATE lookup_workbook_uploads
		SET inventory_recovery_expires_at=NULL,inventory_recovery_review=NULL,expires_at=clock_timestamp()
		WHERE project_id=${projectId} AND id=${id}`.execute(tx);
}

/** Discarding a private upload does not require the source to still match
 * its review. Only the actor with the exact upload binding can discard it. */
export async function expireSourceWorkbookUpload(
	access: WorkbookAccess,
	id: string,
	directoryIds: readonly string[],
) {
	if (access.purpose === "publish") throw workbookUnavailable();
	return withAppTx(async (tx) => {
		const binding = await workbookUploadBinding(tx, access);
		const { projectId, actorId } = access.scope;
		await sql`SELECT 1 FROM lookup_project_state WHERE project_id=${projectId} FOR UPDATE`.execute(
			tx,
		);
		const found = await sql<{
			owner_observation_id: string | null;
		}>`SELECT owner_observation_id
			FROM lookup_workbook_uploads WHERE project_id=${projectId} AND actor_id=${actorId}
			AND table_id=${access.tableId} AND id=${id} AND binding=${binding} FOR UPDATE`.execute(
			tx,
		);
		const upload = found.rows[0];
		if (!upload) return null;
		const attempt = upload.owner_observation_id;
		if (attempt) {
			const running =
				await sql`SELECT 1 FROM lookup_bulk_reservations WHERE project_id=${projectId}
				AND object_id=${attempt} AND state='working' AND expires_at>clock_timestamp()
				UNION ALL SELECT 1 FROM lookup_generations WHERE project_id=${projectId} AND table_id=${access.tableId}
				AND id=${attempt} AND state='staging' AND lease_until>clock_timestamp() AND expires_at>clock_timestamp()`.execute(
					tx,
				);
			if (running.rows.length)
				throw new LookupError(
					"conflict",
					"This workbook check is still running. You can discard it after the check pauses.",
				);
			await sql`UPDATE lookup_generations SET expires_at=date_trunc('second',statement_timestamp())
				WHERE project_id=${projectId} AND table_id=${access.tableId} AND id=${attempt}
				AND state IN ('staging','paused')`.execute(tx);
		}
		await sql`UPDATE lookup_workbook_uploads SET expires_at=clock_timestamp(),
			inventory_recovery_expires_at=clock_timestamp()
			WHERE project_id=${projectId} AND id=${id}`.execute(tx);
		const directories = directoryIds.length
			? await sql<{
					id: string;
				}>`UPDATE lookup_workbook_owner_directory_snapshots
				SET expires_at=clock_timestamp() WHERE project_id=${projectId} AND actor_id=${actorId}
				AND table_id=${access.tableId} AND id=ANY(${directoryIds}::uuid[])
				AND NOT EXISTS (SELECT 1 FROM lookup_workbook_uploads u WHERE u.project_id=${projectId}
					AND u.actor_id=${actorId} AND u.table_id=${access.tableId} AND u.binding=${binding}
					AND u.id<>${id} AND u.expires_at>clock_timestamp())
				RETURNING id`.execute(tx)
			: { rows: [] };
		return { attempt, directories: directories.rows.map(({ id }) => id) };
	});
}

async function prepareWorkbookUpload(access: WorkbookAccess, bytes: number) {
	if (!Number.isSafeInteger(bytes) || bytes <= 0) throw workbookUnavailable();
	await withAppTx(async (tx) => {
		await authorizeWorkbookUpload(tx, access);
		await reclaimLookupWorkbookUpload(tx, access.scope.projectId);
	});
}

async function createWorkbookUpload(
	tx: Transaction<AppDatabase>,
	access: WorkbookAccess,
	bytes: number,
) {
	const binding = await authorizeWorkbookUpload(tx, access);
	const { projectId, actorId } = access.scope;
	const id = randomUUID();
	const expires = new Date(Date.now() + 30 * 60_000);
	// Reserve the input and the same per-row allowance used by other
	// Project lookup storage before admitting the first chunk.
	const charge =
		bytes +
		(Math.ceil(bytes / lookupWorkbookPartBytes) + 1) *
			(512 + Buffer.byteLength(projectId));
	await reserveBulkObject(
		tx,
		{ projectId, actorId, id, binding, kind: "import" },
		charge,
		expires,
	);
	await sql`INSERT INTO lookup_workbook_uploads
		(project_id, table_id, id, actor_id, binding, bytes, expires_at)
		VALUES (${projectId}, ${access.tableId}, ${id}, ${actorId}, ${binding}, ${bytes}, ${expires})`.execute(
		tx,
	);
	return id;
}

export async function beginLookupWorkbookUpload(
	access: WorkbookAccess,
	bytes: number,
) {
	await prepareWorkbookUpload(access, bytes);
	return withAppTx(async (tx) => ({
		id: await createWorkbookUpload(tx, access, bytes),
		partBytes: lookupWorkbookPartBytes,
	})).catch((error: unknown) => {
		throw lookupStorageRefusal(error) ?? error;
	});
}

/** A caller that sends all bytes at once only receives a complete upload ID.
 * If a part fails, the transaction also removes the reservation and prior parts. */
export async function stageInlineLookupWorkbook(
	access: WorkbookAccess,
	workbook: Buffer,
) {
	await prepareWorkbookUpload(access, workbook.length);
	return withAppTx(async (tx) => {
		const id = await createWorkbookUpload(tx, access, workbook.length);
		for (
			let offset = 0;
			offset < workbook.length;
			offset += lookupWorkbookPartBytes
		)
			await appendWorkbookPart(
				tx,
				access,
				id,
				offset,
				workbook.subarray(offset, offset + lookupWorkbookPartBytes),
			);
		return id;
	}).catch((error: unknown) => {
		throw lookupStorageRefusal(error) ?? error;
	});
}

export async function appendLookupWorkbookUpload(
	access: WorkbookAccess,
	id: string,
	offset: number,
	body: Buffer,
) {
	if (
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		offset % lookupWorkbookPartBytes
	)
		throw workbookUnavailable();
	return withAppTx((tx) => appendWorkbookPart(tx, access, id, offset, body));
}

async function appendWorkbookPart(
	tx: Transaction<AppDatabase>,
	access: WorkbookAccess,
	id: string,
	offset: number,
	body: Buffer,
) {
	const upload = await lockedUpload(tx, access, id, "append");
	const total = Number(upload.bytes),
		next = Number(upload.next_byte);
	const { projectId } = access.scope;
	if (
		offset >= total ||
		offset > next ||
		body.length !== Math.min(total - offset, lookupWorkbookPartBytes)
	)
		throw workbookUnavailable();
	if (offset < next) {
		const old = await sql<{ matches: boolean }>`SELECT body=${body} AS matches
			FROM lookup_workbook_upload_parts WHERE project_id=${projectId}
			AND upload_id=${id} AND byte_offset=${offset}`.execute(tx);
		if (!old.rows[0]?.matches) throw workbookUnavailable();
		return { nextByte: next };
	}
	const nextByte = offset + body.length;
	await sql`INSERT INTO lookup_workbook_upload_parts(project_id,upload_id,byte_offset,body)
		VALUES (${projectId},${id},${offset},${body})`.execute(tx);
	await sql`UPDATE lookup_workbook_uploads SET next_byte=${nextByte}
		WHERE project_id=${projectId} AND id=${id}`.execute(tx);
	if (nextByte === total) {
		const charge =
			total +
			(Math.ceil(total / lookupWorkbookPartBytes) + 1) *
				(512 + Buffer.byteLength(projectId));
		await confirmBulkObject(
			tx,
			{
				projectId,
				id,
				actorId: access.scope.actorId,
				binding: upload.binding,
				kind: "import",
			},
			charge,
			upload.expires_at,
		);
	}
	return { nextByte };
}

/** A receipt opens only a complete, immutable archive. Recheck the initiating
 * grant and expiry on each range. Uploaded bytes never become downloadable. */
export async function readLookupWorkbookUpload(
	access: WorkbookAccess,
	id: string,
): Promise<RandomAccessBytes> {
	const upload = await withAppTx((tx) => lockedUpload(tx, access, id, "read"));
	if (upload.next_byte !== upload.bytes) throw workbookUnavailable();
	const size = Number(upload.bytes);
	return {
		size,
		async read(at, length) {
			const end = Math.min(size, at + length);
			if (at >= end) return new Uint8Array();
			if (
				!Number.isSafeInteger(at) ||
				at < 0 ||
				!Number.isSafeInteger(length) ||
				length > lookupWorkbookPartBytes
			)
				throw workbookUnavailable();
			const offset =
				Math.floor(at / lookupWorkbookPartBytes) * lookupWorkbookPartBytes;
			return withAppTx(async (tx) => {
				await lockedUpload(tx, access, id, "read");
				const parts = await sql<{ byte_offset: string; body: Buffer }>`
					SELECT byte_offset, substring(body from
						greatest(1,${at}::bigint - byte_offset + 1)::integer for
						(least(byte_offset + octet_length(body),${end}::bigint) -
							greatest(byte_offset,${at}::bigint))::integer) AS body
					FROM lookup_workbook_upload_parts WHERE project_id=${access.scope.projectId}
					AND upload_id=${id} AND byte_offset>=${offset} AND byte_offset<${end}
					ORDER BY byte_offset`.execute(tx);
				const bytes = Buffer.concat(parts.rows.map((part) => part.body));
				if (bytes.length !== end - at) throw workbookUnavailable();
				return bytes;
			});
		},
	};
}

export async function openWorkbookOwnerObservation(
	access: WorkbookAccess,
	id: string,
	resumeInventory = false,
) {
	return withAppTx(async (tx) => {
		const upload = await lockedUpload(tx, access, id, "append");
		if (upload.next_byte !== upload.bytes) throw workbookUnavailable();
		const { projectId, actorId } = access.scope;
		if (upload.owner_observation_id) {
			const active = await sql`SELECT 1 FROM lookup_bulk_reservations
				WHERE project_id=${projectId} AND object_id=${upload.owner_observation_id}
				AND state='working' AND expires_at>clock_timestamp()
				UNION ALL SELECT 1 FROM lookup_generations
				WHERE project_id=${projectId} AND table_id=${access.tableId}
				AND actor_id=${actorId} AND id=${upload.owner_observation_id}
				AND state='staging' AND lease_until>clock_timestamp()
				AND expires_at>clock_timestamp()`.execute(tx);
			if (active.rows.length)
				throw new LookupError(
					"conflict",
					"This workbook is already being checked. You can retry after that check finishes.",
				);
		}
		let attempt: string = randomUUID();
		if (resumeInventory && upload.owner_observation_id) {
			const paused = await sql`SELECT 1 FROM lookup_generations
				WHERE project_id=${projectId} AND table_id=${access.tableId}
				AND actor_id=${actorId} AND id=${upload.owner_observation_id}
				AND (state='paused' OR (state='staging' AND lease_until<=clock_timestamp()))
				AND expires_at>clock_timestamp()`.execute(tx);
			if (paused.rows.length === 1) attempt = upload.owner_observation_id;
		}
		const reservation = {
			projectId,
			actorId,
			id: attempt,
			binding: upload.binding,
			kind: "import",
		} as const;
		const workExpires = resumeInventory
			? new Date(
					Math.min(
						upload.expires_at.getTime(),
						Date.now() + RUNTIME_CAPABILITIES.cloudRunRequestSeconds * 1000,
					),
				)
			: upload.expires_at;
		await holdBulkWork(tx, reservation, workExpires);
		const sameAttempt = attempt === upload.owner_observation_id;
		const observer = { uploadId: id, attempt, runnerId: randomUUID() };
		if (sameAttempt) {
			// Workbook spellings survive a pause. Resolve each one again
			// against the current owner directory after resuming.
			await sql`UPDATE lookup_workbook_owner_names SET remote_id=NULL,
				remote_revision=NULL,ambiguous=false,mobile_identity_checked=false
				WHERE project_id=${projectId} AND upload_id=${id} AND attempt_id=${attempt}`.execute(
				tx,
			);
		}
		await sql`UPDATE lookup_workbook_uploads SET owner_observation_id=${attempt},
			owner_observation_runner=${observer.runnerId},
			inventory_rechecked=CASE WHEN ${sameAttempt} THEN inventory_rechecked ELSE NULL END,
			inventory_recheck_digest=CASE WHEN ${sameAttempt} THEN inventory_recheck_digest ELSE NULL END
			WHERE project_id=${projectId} AND id=${id}`.execute(tx);
		const rechecked =
			sameAttempt &&
			upload.inventory_rechecked &&
			upload.inventory_recheck_digest
				? {
						offset: upload.inventory_rechecked,
						throughDigest: upload.inventory_recheck_digest,
					}
				: undefined;
		return { observer, reservation, rechecked, resumingInventory: sameAttempt };
	});
}

export async function storeWorkbookInventoryRecheck(
	access: WorkbookAccess,
	id: string,
	attempt: string,
	progress: { offset: number; throughDigest: string },
) {
	await withAppTx(async (tx) => {
		const upload = await lockedUpload(tx, access, id, "append");
		if (upload.owner_observation_id !== attempt) throw workbookUnavailable();
		if (
			progress.offset === upload.inventory_rechecked &&
			progress.throughDigest === upload.inventory_recheck_digest
		)
			return;
		if (progress.offset <= (upload.inventory_rechecked ?? 0))
			throw workbookUnavailable();
		await sql`UPDATE lookup_workbook_uploads SET inventory_rechecked=${progress.offset},
			inventory_recheck_digest=${progress.throughDigest}
			WHERE project_id=${access.scope.projectId} AND id=${id}`.execute(tx);
	});
}

export async function releaseWorkbookObservationSlot(
	reservation: Awaited<
		ReturnType<typeof openWorkbookOwnerObservation>
	>["reservation"],
	observer: NonNullable<WorkbookAccess["observation"]>,
) {
	await withAppTx(async (tx) => {
		const owned = await sql`SELECT 1 FROM lookup_workbook_uploads
			WHERE project_id=${reservation.projectId} AND actor_id=${reservation.actorId}
			AND id=${observer.uploadId} AND binding=${reservation.binding}
			AND owner_observation_id=${observer.attempt} AND owner_observation_runner=${observer.runnerId}
			FOR UPDATE`.execute(tx);
		if (!owned.rows.length) return;
		await lockLookupBudget(tx, reservation.projectId);
		await markBulkObjectDeleting(tx, reservation);
		await refundDeletedBulkObject(tx, reservation);
	});
}

export type ObservedWorkbookOwnerRow<Owners extends object = object> = {
	readonly rowId: string;
	readonly ordinal: number;
	readonly workerDigest: string;
	readonly owners: Owners;
};

export async function requireWorkbookOwnerObservation(
	tx: Transaction<AppDatabase>,
	access: WorkbookAccess,
	id: string,
	attempt: string,
) {
	const upload = await lockedUpload(tx, access, id, "read");
	if (upload.owner_observation_id !== attempt) throw workbookUnavailable();
}

export async function appendWorkbookOwnerObservation(
	access: WorkbookAccess,
	id: string,
	attempt: string,
	rows: readonly ObservedWorkbookOwnerRow[],
	replay = false,
) {
	if (!rows.length) return;
	await withAppTx(async (tx) => {
		const upload = await lockedUpload(tx, access, id, "append");
		if (upload.owner_observation_id !== attempt) throw workbookUnavailable();
		const { projectId } = access.scope;
		const stored = await sql<{ used: string; accepted: number }>`
			WITH staged AS (
				SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) r(
					ordinal integer,"rowId" text,"workerDigest" text,owners jsonb)
			), inserted AS (
				INSERT INTO lookup_workbook_owner_observations
					(project_id,upload_id,attempt_id,ordinal,source_id,worker_digest,owners)
				SELECT ${projectId},${id}::uuid,${attempt}::uuid,r.ordinal,r."rowId",r."workerDigest",r.owners
				FROM staged r
				${replay ? sql`ON CONFLICT (project_id,upload_id,attempt_id,ordinal) DO NOTHING` : sql``}
				RETURNING owners
			), existing AS (
				SELECT 1 FROM staged r JOIN lookup_workbook_owner_observations o
				ON o.project_id=${projectId} AND o.upload_id=${id} AND o.attempt_id=${attempt}
				AND o.ordinal=r.ordinal AND o.source_id=r."rowId" AND o.worker_digest=r."workerDigest"
				AND o.owners=r.owners
			), named AS (
				INSERT INTO lookup_workbook_owner_names(project_id, upload_id, attempt_id, kind, name_hash, name)
				SELECT DISTINCT ${projectId},${id}::uuid,${attempt}::uuid,k.kind,
					encode(sha256(convert_to(n.name, 'UTF8')), 'hex'),n.name
				FROM inserted i CROSS JOIN LATERAL jsonb_each(i.owners) k(kind, names)
				CROSS JOIN LATERAL jsonb_array_elements_text(k.names) n(name)
				ON CONFLICT DO NOTHING RETURNING name
			) SELECT coalesce((SELECT sum(640 + octet_length(${projectId}::text) + octet_length(owners::text)) FROM inserted),0)
				+ coalesce((SELECT sum(896 + octet_length(${projectId}::text) + octet_length(name)) FROM named),0) AS used,
				((SELECT count(*) FROM inserted)+(SELECT count(*) FROM existing))::int AS accepted`.execute(
			tx,
		);
		if (stored.rows[0].accepted !== rows.length) throw workbookUnavailable();
		await settleLookupSqlBytes(tx, projectId, BigInt(stored.rows[0].used));
	}).catch((error: unknown) => {
		throw lookupStorageRefusal(error) ?? error;
	});
}

export async function readWorkbookOwnerNamePage(
	access: WorkbookAccess,
	id: string,
	attempt: string,
	kind: string,
	after = "",
) {
	return withAppTx(async (tx) => {
		const upload = await lockedUpload(tx, access, id, "read");
		if (upload.owner_observation_id !== attempt) throw workbookUnavailable();
		const result = await sql<{
			name: string;
			remoteId: string | null;
			revision: string | null;
			cursor: string;
		}>`
			SELECT name,remote_id AS "remoteId",remote_revision AS revision,name_hash AS cursor FROM lookup_workbook_owner_names
			WHERE project_id=${access.scope.projectId} AND upload_id=${id}
			AND attempt_id=${attempt} AND kind=${kind} AND name_hash>${after}
			ORDER BY name_hash LIMIT 100`.execute(tx);
		return result.rows;
	});
}

export async function bindWorkbookOwnerNames(
	access: WorkbookAccess,
	id: string,
	attempt: string,
	kind: string,
	observed: readonly { name: string; id: string; revision: string | null }[],
) {
	if (!observed.length) return;
	await withAppTx(async (tx) => {
		const upload = await lockedUpload(tx, access, id, "append");
		if (upload.owner_observation_id !== attempt) throw workbookUnavailable();
		// Native directory entries may project to the same Excel name. If
		// two IDs match it, keep the ambiguity even if later pages agree.
		await sql`WITH matches AS (
			SELECT name,min(id) AS id,min(revision) AS revision,count(DISTINCT id)>1 AS ambiguous
			FROM jsonb_to_recordset(${JSON.stringify(observed)}::jsonb) p(name text,id text,revision text)
			GROUP BY name
		) UPDATE lookup_workbook_owner_names n SET
			remote_id=coalesce(n.remote_id,m.id),remote_revision=coalesce(n.remote_revision,m.revision),
			ambiguous=n.ambiguous OR m.ambiguous OR (n.remote_id IS NOT NULL AND n.remote_id<>m.id)
			FROM matches m WHERE n.project_id=${access.scope.projectId}
			AND n.upload_id=${id} AND n.attempt_id=${attempt} AND n.kind=${kind}
			AND n.name_hash=encode(sha256(convert_to(m.name, 'UTF8')), 'hex') AND n.name=m.name`.execute(
			tx,
		);
	});
}

/** HQ's raw name can label a mobile worker and a web user. Recheck the
 * mobile registration when either observation has more than one candidate. */
export async function ambiguousWorkbookWorkerNames(
	access: WorkbookAccess,
	id: string,
	attempt: string,
	snapshot: string,
	after: string,
) {
	return withAppTx(async (tx) => {
		const upload = await lockedUpload(tx, access, id, "read");
		if (upload.owner_observation_id !== attempt) throw workbookUnavailable();
		const { projectId, actorId } = access.scope;
		const candidates = await sql<{
			name: string;
			cursor: string;
		}>`SELECT n.name,n.name_hash AS cursor
			FROM lookup_workbook_owner_names n
			WHERE n.project_id=${projectId} AND n.upload_id=${id} AND n.attempt_id=${attempt}
			AND n.kind='user' AND n.name_hash>${after} AND n.remote_id IS NOT NULL
			AND (n.ambiguous OR EXISTS (
				SELECT 1 FROM lookup_workbook_owner_directory_snapshots s
				JOIN lookup_workbook_owner_directory_names d ON (d.project_id,d.snapshot_id)=(s.project_id,s.id)
				WHERE s.project_id=n.project_id AND s.actor_id=${actorId} AND s.table_id=${access.tableId}::uuid
				AND s.id=${snapshot}::uuid AND d.kind=n.kind AND d.name_hash=n.name_hash
				AND s.expires_at>transaction_timestamp() LIMIT 1 OFFSET 1
			)) ORDER BY n.name_hash LIMIT 100`.execute(tx);
		return candidates.rows;
	});
}

export async function bindWorkbookWorkerRegistration(
	access: WorkbookAccess,
	id: string,
	attempt: string,
	name: string,
	remoteId: string,
) {
	await withAppTx(async (tx) => {
		const upload = await lockedUpload(tx, access, id, "append");
		if (upload.owner_observation_id !== attempt) throw workbookUnavailable();
		const updated = await sql`UPDATE lookup_workbook_owner_names SET
			remote_id=${remoteId}, ambiguous=false, mobile_identity_checked=true
			WHERE project_id=${access.scope.projectId} AND upload_id=${id} AND attempt_id=${attempt}
			AND kind='user' AND name_hash=encode(sha256(convert_to(${name}, 'UTF8')), 'hex') AND name=${name}`.execute(
			tx,
		);
		if (updated.numAffectedRows !== BigInt(1)) throw workbookUnavailable();
	});
}

export async function workbookOwnerNamesMatchReview(
	access: WorkbookAccess,
	id: string,
	attempt: string,
	kind: string,
	snapshot: string,
) {
	return withAppTx(async (tx) => {
		const upload = await lockedUpload(tx, access, id, "read");
		if (upload.owner_observation_id !== attempt) throw workbookUnavailable();
		const { projectId, actorId } = access.scope;
		const result = await sql`SELECT 1 FROM lookup_workbook_owner_names n
			CROSS JOIN LATERAL (
				SELECT count(*) AS candidates, bool_or(d.remote_id=n.remote_id
					AND d.revision IS NOT DISTINCT FROM n.remote_revision) AS same
				FROM lookup_workbook_owner_directory_snapshots s
				JOIN lookup_workbook_owner_directory_names d ON (d.project_id,d.snapshot_id)=(s.project_id,s.id)
				WHERE s.project_id=n.project_id AND s.actor_id=${actorId}
				AND s.table_id=${access.tableId}::uuid AND s.id=${snapshot}::uuid
				AND d.kind=n.kind AND d.name_hash=n.name_hash AND s.expires_at>transaction_timestamp()
			) before
			WHERE n.project_id=${projectId} AND n.upload_id=${id} AND n.attempt_id=${attempt}
			AND n.kind=${kind} AND (n.ambiguous OR n.remote_id IS NULL
				OR (NOT n.mobile_identity_checked AND before.candidates<>1) OR before.same IS NOT TRUE) LIMIT 1`.execute(
			tx,
		);
		return result.rows.length === 0;
	});
}

/** Keep the cursor under the same actor, connection and review. The write
 * may use its own transaction so no second connection requests its locks. */
export async function readWorkbookOwnerObservationPage<Owners extends object>(
	tx: Transaction<AppDatabase>,
	access: WorkbookAccess,
	id: string,
	attempt: string,
	offset: number,
) {
	await requireWorkbookOwnerObservation(tx, access, id, attempt);
	const rows = await sql<ObservedWorkbookOwnerRow<Owners>>`
		WITH candidates AS (
			SELECT project_id,upload_id,attempt_id,ordinal,source_id,worker_digest,owners
			FROM lookup_workbook_owner_observations WHERE project_id=${access.scope.projectId}
			AND upload_id=${id} AND attempt_id=${attempt} AND ordinal>=${offset}
			ORDER BY ordinal LIMIT 128
		), weighted AS (
			SELECT *, sum(512 + octet_length(owners::text)) OVER (
				ORDER BY ordinal ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
			) AS bytes_before FROM candidates
		), page AS (SELECT * FROM weighted WHERE coalesce(bytes_before,0) < 262144)
		SELECT ordinal,source_id AS "rowId",worker_digest AS "workerDigest",
			(SELECT jsonb_object_agg(kind, resolved) FROM (
				SELECT o.kind, coalesce((
					SELECT jsonb_agg(jsonb_build_object('name', token.name, 'id', n.remote_id) ORDER BY token.ordinal)
					FROM jsonb_array_elements_text(o.names) WITH ORDINALITY token(name, ordinal)
					LEFT JOIN lookup_workbook_owner_names n ON
						(n.project_id,n.upload_id,n.attempt_id,n.kind)=(p.project_id,p.upload_id,p.attempt_id,o.kind)
						AND n.name_hash=encode(sha256(convert_to(token.name, 'UTF8')), 'hex')
						AND n.name=token.name AND NOT n.ambiguous
				),'[]'::jsonb) AS resolved FROM jsonb_each(p.owners) o(kind,names)
			) principals) AS owners
		FROM page p ORDER BY ordinal`.execute(tx);
	return rows.rows;
}

export async function verifiedWorkbookOwnerIds(
	tx: Transaction<AppDatabase>,
	access: WorkbookAccess,
	id: string,
	attempt: string,
) {
	await requireWorkbookOwnerObservation(tx, access, id, attempt);
	return sql`
		SELECT DISTINCT kind,remote_id AS id FROM lookup_workbook_owner_names
		WHERE project_id=${access.scope.projectId} AND upload_id=${id} AND attempt_id=${attempt}
		AND remote_id IS NOT NULL AND NOT ambiguous`;
}

async function reclaimWorkbookEvidenceBatch(
	tx: Transaction<AppDatabase>,
	projectId: string,
	uploadId: string,
	currentAttempt?: string,
) {
	const oldAttemptOnly = currentAttempt
		? sql`AND attempt_id<>${currentAttempt}::uuid`
		: sql``;
	const names = await sql<{ bytes: string | null }>`
		WITH deleted AS (
			DELETE FROM lookup_workbook_owner_names WHERE ctid IN (
				SELECT ctid FROM lookup_workbook_owner_names WHERE project_id=${projectId}
				AND upload_id=${uploadId} ${oldAttemptOnly} LIMIT 128)
			RETURNING name
		) SELECT sum(896 + octet_length(${projectId}::text) + octet_length(name)) AS bytes FROM deleted`.execute(
		tx,
	);
	if (names.rows[0].bytes !== null) {
		await settleLookupSqlBytes(tx, projectId, -BigInt(names.rows[0].bytes));
		return true;
	}
	const owners = await sql<{ bytes: string | null }>`
		WITH deleted AS (
			DELETE FROM lookup_workbook_owner_observations WHERE ctid IN (
				SELECT ctid FROM lookup_workbook_owner_observations WHERE project_id=${projectId}
				AND upload_id=${uploadId} ${oldAttemptOnly} LIMIT 128)
			RETURNING owners
		) SELECT sum(640 + octet_length(${projectId}::text) + octet_length(owners::text)) AS bytes FROM deleted`.execute(
		tx,
	);
	if (owners.rows[0].bytes !== null) {
		await settleLookupSqlBytes(tx, projectId, -BigInt(owners.rows[0].bytes));
		return true;
	}
	return false;
}

export async function reclaimSupersededWorkbookEvidence(
	access: WorkbookAccess,
	uploadId: string,
	currentAttempt: string,
) {
	return withAppTx(async (tx) => {
		const upload = await lockedUpload(tx, access, uploadId, "append");
		if (upload.owner_observation_id !== currentAttempt)
			throw workbookUnavailable();
		await lockLookupBudget(tx, access.scope.projectId);
		return reclaimWorkbookEvidenceBatch(
			tx,
			access.scope.projectId,
			uploadId,
			currentAttempt,
		);
	});
}

/** Delete at most one bounded group of expired chunks. Refund only after the
 * last physical chunk is gone. The existing per-Project cleanup can resume. */
export async function reclaimLookupWorkbookUpload(
	tx: Transaction<AppDatabase>,
	projectId: string,
	uploadId?: string,
) {
	await lockLookupBudget(tx, projectId);
	const expired = await sql<{ id: string; actor_id: string; binding: string }>`
		SELECT id, actor_id, binding FROM lookup_workbook_uploads
		WHERE project_id=${projectId} AND expires_at<=clock_timestamp()
		${uploadId ? sql`AND id=${uploadId}` : sql``}
		ORDER BY expires_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`.execute(tx);
	const held = expired.rows[0];
	if (!held) {
		if (uploadId) return false;
		if (await reclaimWorkbookOwnerDirectoryPage(tx, projectId)) return true;
		const released =
			await sql`DELETE FROM lookup_bulk_reservations WHERE ctid IN (
			SELECT ctid FROM lookup_bulk_reservations WHERE project_id=${projectId} AND kind='import'
			AND bytes=0 AND expires_at<=clock_timestamp() LIMIT 128 FOR UPDATE SKIP LOCKED)`.execute(
				tx,
			);
		return Boolean(released.numAffectedRows);
	}
	if (await reclaimWorkbookEvidenceBatch(tx, projectId, held.id)) return true;
	const deleted =
		await sql`DELETE FROM lookup_workbook_upload_parts WHERE ctid IN (
		SELECT ctid FROM lookup_workbook_upload_parts WHERE project_id=${projectId}
		AND upload_id=${held.id} LIMIT 128)`.execute(tx);
	if (deleted.numAffectedRows) return true;
	const reservation = {
		projectId,
		id: held.id,
		actorId: held.actor_id,
		binding: held.binding,
		kind: "import",
	} as const;
	await markBulkObjectDeleting(tx, reservation);
	await refundDeletedBulkObject(tx, reservation);
	return true;
}
