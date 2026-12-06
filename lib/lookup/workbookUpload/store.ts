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
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { LookupError } from "../errors";
import {
	confirmBulkObject,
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

export type WorkbookAccess = {
	scope: LookupScope;
	grant: ProjectDataGrant;
	tableId: LookupTableId;
	purpose: "source" | "takeover" | "publish";
	review: string;
	requireReview: (tx: Transaction<AppDatabase>) => Promise<boolean>;
};
const workbookUnavailable = () =>
	new LookupError(
		"not_found",
		"This workbook is no longer available for this review. You can reopen the review and choose the file again.",
	);

async function authorizeWorkbookUpload(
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
	if (!(await access.requireReview(tx))) throw workbookUnavailable();
	return canonicalJsonDigest([
		"hq-selected-workbook",
		tableId,
		purpose,
		access.review,
		grantKey,
	]);
}

type Upload = {
	id: string;
	bytes: string;
	next_byte: string;
	binding: string;
	expires_at: Date;
	owner_observation_id: string | null;
};

async function lockedUpload(
	tx: Transaction<AppDatabase>,
	access: WorkbookAccess,
	id: string,
	mode: "read" | "append",
) {
	const binding = await authorizeWorkbookUpload(tx, access);
	const { projectId, actorId } = access.scope;
	const row = await sql<Upload>`
		SELECT id,bytes,next_byte,binding,expires_at,owner_observation_id FROM lookup_workbook_uploads
		WHERE project_id=${projectId} AND actor_id=${actorId} AND table_id=${access.tableId}
		AND id=${id} AND binding=${binding} AND expires_at>clock_timestamp()
		${mode === "read" ? sql`FOR SHARE` : sql`FOR UPDATE`}
	`.execute(tx);
	if (!row.rows[0]) throw workbookUnavailable();
	return row.rows[0];
}

export async function beginLookupWorkbookUpload(
	access: WorkbookAccess,
	bytes: number,
) {
	if (!Number.isSafeInteger(bytes) || bytes <= 0) throw workbookUnavailable();
	return withAppTx(async (tx) => {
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
		await reclaimLookupWorkbookUpload(tx, projectId);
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
		return { id, partBytes: lookupWorkbookPartBytes };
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
	return withAppTx(async (tx) => {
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
	});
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
) {
	return withAppTx(async (tx) => {
		const upload = await lockedUpload(tx, access, id, "append");
		if (upload.next_byte !== upload.bytes) throw workbookUnavailable();
		const attempt = randomUUID();
		await sql`UPDATE lookup_workbook_uploads SET owner_observation_id=${attempt}
			WHERE project_id=${access.scope.projectId} AND id=${id}`.execute(tx);
		return attempt;
	});
}

export type ObservedWorkbookOwnerRow<Owners extends object = object> = {
	readonly rowId: string;
	readonly ordinal: number;
	readonly workerDigest: string;
	readonly owners: Owners;
};

export async function appendWorkbookOwnerObservation(
	access: WorkbookAccess,
	id: string,
	attempt: string,
	rows: readonly ObservedWorkbookOwnerRow[],
) {
	if (!rows.length) return;
	await withAppTx(async (tx) => {
		const upload = await lockedUpload(tx, access, id, "append");
		if (upload.owner_observation_id !== attempt) throw workbookUnavailable();
		const { projectId } = access.scope;
		const stored = await sql<{ used: string }>`
			WITH inserted AS (
				INSERT INTO lookup_workbook_owner_observations
					(project_id,upload_id,attempt_id,ordinal,source_id,worker_digest,owners)
				SELECT ${projectId},${id}::uuid,${attempt}::uuid,r.ordinal,r."rowId",r."workerDigest",r.owners
				FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) r(
					ordinal integer,"rowId" text,"workerDigest" text,owners jsonb)
				RETURNING owners
			) SELECT sum(640 + octet_length(${projectId}::text) + octet_length(owners::text)) AS used FROM inserted`.execute(
			tx,
		);
		await settleLookupSqlBytes(tx, projectId, BigInt(stored.rows[0].used));
	}).catch((error: unknown) => {
		throw lookupStorageRefusal(error) ?? error;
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
	const upload = await lockedUpload(tx, access, id, "read");
	if (upload.owner_observation_id !== attempt) throw workbookUnavailable();
	const rows = await sql<ObservedWorkbookOwnerRow<Owners>>`
		SELECT ordinal,source_id AS "rowId",worker_digest AS "workerDigest",owners
		FROM lookup_workbook_owner_observations WHERE project_id=${access.scope.projectId}
		AND upload_id=${id} AND attempt_id=${attempt} AND ordinal>=${offset} ORDER BY ordinal LIMIT 128`.execute(
		tx,
	);
	return rows.rows;
}

/** Delete at most one bounded group of expired chunks. Refund only after the
 * last physical chunk is gone. The existing per-Project cleanup can resume. */
export async function reclaimLookupWorkbookUpload(
	tx: Transaction<AppDatabase>,
	projectId: string,
) {
	await lockLookupBudget(tx, projectId);
	const expired = await sql<{ id: string; actor_id: string; binding: string }>`
		SELECT id, actor_id, binding FROM lookup_workbook_uploads
		WHERE project_id=${projectId} AND expires_at<=clock_timestamp()
		ORDER BY expires_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`.execute(tx);
	const held = expired.rows[0];
	if (!held) return false;
	const owners = await sql<{ bytes: string | null }>`
		WITH deleted AS (
			DELETE FROM lookup_workbook_owner_observations WHERE ctid IN (
				SELECT ctid FROM lookup_workbook_owner_observations WHERE project_id=${projectId}
				AND upload_id=${held.id} LIMIT 128)
			RETURNING owners
		) SELECT sum(640 + octet_length(${projectId}::text) + octet_length(owners::text)) AS bytes FROM deleted`.execute(
		tx,
	);
	if (owners.rows[0].bytes !== null) {
		await settleLookupSqlBytes(tx, projectId, -BigInt(owners.rows[0].bytes));
		return true;
	}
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
