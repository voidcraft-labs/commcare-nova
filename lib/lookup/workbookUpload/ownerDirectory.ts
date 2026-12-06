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

/** Reviews retain hashes of workbook spellings, scoped to the actor and table.
 * Unselected names are never returned to either the application or the builder. */
export async function appendWorkbookOwnerDirectoryPage(
	tx: Transaction<AppDatabase>,
	{ projectId, actorId, tableId }: WorkbookOwnerDirectoryAccess,
	snapshot: string,
	expires: Date,
	kind: string,
	rows: readonly DirectoryRow[],
) {
	if (rows.length === 0) return;
	await lockLookupBudget(tx, projectId);
	const page = rows.map(({ id, name, revision }) => ({
		id,
		name_hash: createHash("sha256").update(name).digest("hex"),
		revision,
	}));
	const inserted = await sql<{ bytes: string }>`WITH added AS (
		INSERT INTO lookup_workbook_owner_directory_snapshots
			(project_id,actor_id,table_id,snapshot_id,kind,name_hash,remote_id,revision,expires_at)
		SELECT ${projectId},${actorId},${tableId}::uuid,${snapshot}::uuid,${kind},name_hash,id,revision,${expires}
		FROM jsonb_to_recordset(${JSON.stringify(page)}::jsonb) r(id text,name_hash text,revision text)
		ON CONFLICT DO NOTHING RETURNING project_id,actor_id,remote_id,revision
	) SELECT coalesce(sum(896 + octet_length(project_id) + octet_length(actor_id)
		+ octet_length(remote_id) + coalesce(octet_length(revision),0)),0) AS bytes FROM added`.execute(
		tx,
	);
	await settleLookupSqlBytes(tx, projectId, BigInt(inserted.rows[0].bytes));
}

/** The Project cleanup releases rows and their storage charge together. */
export async function reclaimWorkbookOwnerDirectoryPage(
	tx: Transaction<AppDatabase>,
	projectId: string,
) {
	const removed = await sql<{ bytes: string | null }>`WITH gone AS (
		DELETE FROM lookup_workbook_owner_directory_snapshots WHERE ctid IN (
			SELECT ctid FROM lookup_workbook_owner_directory_snapshots
			WHERE project_id=${projectId} AND expires_at<=clock_timestamp()
			ORDER BY expires_at LIMIT 128 FOR UPDATE SKIP LOCKED
		) RETURNING project_id,actor_id,remote_id,revision
	) SELECT sum(896 + octet_length(project_id) + octet_length(actor_id)
		+ octet_length(remote_id) + coalesce(octet_length(revision),0)) AS bytes FROM gone`.execute(
		tx,
	);
	const { bytes } = removed.rows[0];
	if (bytes === null) return false;
	await settleLookupSqlBytes(tx, projectId, -BigInt(bytes));
	return true;
}
