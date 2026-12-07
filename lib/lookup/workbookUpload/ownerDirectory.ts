import "server-only";

import { createHash } from "node:crypto";
import { sql, type Transaction } from "kysely";
import type { AppDatabase } from "@/lib/db/pg";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import { lockLookupBudget, settleLookupSqlBytes } from "../generations/budget";

export type WorkbookOwnerDirectoryAccess = {
	projectId: string;
	actorId: string;
	tableId: LookupTableId;
};

type DirectoryRow = { id: string; name: string; revision: string | null };

export async function createWorkbookOwnerDirectory(
	tx: Transaction<AppDatabase>,
	{ projectId, actorId, tableId }: WorkbookOwnerDirectoryAccess,
	id: string,
	minutes: number,
) {
	await lockLookupBudget(tx, projectId);
	await sql`INSERT INTO lookup_workbook_owner_directory_snapshots (project_id,id,actor_id,table_id,expires_at)
		VALUES (${projectId},${id}::uuid,${actorId},${tableId}::uuid,clock_timestamp()+${minutes}::int*interval '1 minute')`.execute(
		tx,
	);
	await settleLookupSqlBytes(
		tx,
		projectId,
		896 + Buffer.byteLength(projectId) + Buffer.byteLength(actorId),
	);
}

/** Set the review's expiry after capturing pages, or expire a failed capture. */
export async function setWorkbookOwnerDirectoryExpiry(
	tx: Transaction<AppDatabase>,
	{ projectId, actorId, tableId }: WorkbookOwnerDirectoryAccess,
	id: string,
	minutes: number,
) {
	const updated =
		await sql`UPDATE lookup_workbook_owner_directory_snapshots SET expires_at=clock_timestamp()+${minutes}::int*interval '1 minute'
		WHERE project_id=${projectId} AND id=${id}::uuid AND actor_id=${actorId} AND table_id=${tableId}::uuid
		AND expires_at>clock_timestamp()`.execute(tx);
	return Boolean(updated.numAffectedRows);
}

/** Reviews retain hashes of workbook spellings, scoped to the actor and table. */
export async function appendWorkbookOwnerDirectoryPage(
	tx: Transaction<AppDatabase>,
	{ projectId, actorId, tableId }: WorkbookOwnerDirectoryAccess,
	snapshot: string,
	kind: string,
	rows: readonly DirectoryRow[],
) {
	if (rows.length === 0) return;
	await lockLookupBudget(tx, projectId);
	const locked =
		await sql`SELECT 1 FROM lookup_workbook_owner_directory_snapshots
		WHERE project_id=${projectId} AND id=${snapshot}::uuid AND actor_id=${actorId} AND table_id=${tableId}::uuid
		AND expires_at>clock_timestamp() FOR SHARE`.execute(tx);
	if (!locked.rows.length)
		throw new Error("The workbook owner snapshot expired.");
	const page = rows.map(({ id, name, revision }) => ({
		id,
		name_hash: createHash("sha256").update(name).digest("hex"),
		revision,
	}));
	const inserted = await sql<{ bytes: string }>`WITH added AS (
		INSERT INTO lookup_workbook_owner_directory_names (project_id,snapshot_id,kind,name_hash,remote_id,revision)
		SELECT ${projectId},${snapshot}::uuid,${kind},name_hash,id,revision
		FROM jsonb_to_recordset(${JSON.stringify(page)}::jsonb) r(id text,name_hash text,revision text)
		ON CONFLICT DO NOTHING RETURNING project_id,remote_id,revision
	) SELECT coalesce(sum(896 + octet_length(project_id) + octet_length(remote_id)
		+ coalesce(octet_length(revision),0)),0) AS bytes FROM added`.execute(tx);
	await settleLookupSqlBytes(tx, projectId, BigInt(inserted.rows[0].bytes));
}

/** The Project cleanup releases bounded rows and their storage charge together.
 * Its caller holds the budget lock before acquiring a snapshot lock. */
export async function reclaimWorkbookOwnerDirectoryPage(
	tx: Transaction<AppDatabase>,
	projectId: string,
	snapshotId?: string,
) {
	const expired = await sql<{ id: string; actor_id: string }>`SELECT id,actor_id
		FROM lookup_workbook_owner_directory_snapshots
		WHERE project_id=${projectId} AND expires_at<=clock_timestamp()
		${snapshotId ? sql`AND id=${snapshotId}::uuid` : sql``}
		ORDER BY expires_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`.execute(tx);
	const snapshot = expired.rows[0];
	if (!snapshot) return false;
	const removed = await sql<{ bytes: string | null }>`WITH gone AS (
		DELETE FROM lookup_workbook_owner_directory_names WHERE ctid IN (
			SELECT ctid FROM lookup_workbook_owner_directory_names
			WHERE project_id=${projectId} AND snapshot_id=${snapshot.id}::uuid LIMIT 1000
		) RETURNING project_id,remote_id,revision
	) SELECT sum(896 + octet_length(project_id) + octet_length(remote_id)
		+ coalesce(octet_length(revision),0)) AS bytes FROM gone`.execute(tx);
	const { bytes } = removed.rows[0];
	if (bytes !== null) {
		await settleLookupSqlBytes(tx, projectId, -BigInt(bytes));
		return true;
	}
	await sql`DELETE FROM lookup_workbook_owner_directory_snapshots
		WHERE project_id=${projectId} AND id=${snapshot.id}::uuid`.execute(tx);
	await settleLookupSqlBytes(
		tx,
		projectId,
		-(
			896 +
			Buffer.byteLength(projectId) +
			Buffer.byteLength(snapshot.actor_id)
		),
	);
	return true;
}
