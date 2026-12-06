import { type QueryExecutorProvider, sql } from "kysely";

interface DeviceRestoreAudience {
	readonly appId: string;
	readonly projectId: string;
	readonly key: string;
}

/** Only authorized rows from this restore may enter the result. Keep a held
 * case's original place, remove cases the worker lost and append new rows in
 * the order the restore delivered them. Edit timestamps never move a case. */
export async function orderDeviceRestore<
	Row extends { readonly case_id: string },
>(
	tx: QueryExecutorProvider,
	{ appId, projectId, key }: DeviceRestoreAudience,
	rows: readonly Row[],
): Promise<readonly Row[]> {
	const {
		rows: [prior],
	} = await sql<{ case_ids: string[]; renew: boolean }>`
		SELECT case_ids, expires_at <= CURRENT_TIMESTAMP + INTERVAL '1 day' AS renew
		FROM public.preview_restore_order
		WHERE app_id = ${appId} AND project_id = ${projectId} AND device_key = ${key}
			AND expires_at > CURRENT_TIMESTAMP`.execute(tx);
	const available = new Map(rows.map((row) => [row.case_id, row]));
	const ordered: Row[] = [];
	for (const id of prior?.case_ids ?? []) {
		const row = available.get(id);
		if (!row) continue;
		ordered.push(row);
		available.delete(id);
	}
	for (const row of available.values()) ordered.push(row);
	const caseIds = ordered.map((row) => row.case_id);
	if (
		prior?.renew === false &&
		caseIds.length === prior.case_ids.length &&
		caseIds.every((id, index) => id === prior.case_ids[index])
	)
		return ordered;

	// A move clears this Project's device order under the app lock. A stale
	// restore must not recreate an order for an app that has already moved.
	const placement = await sql`SELECT 1 FROM public.apps
		WHERE id = ${appId} AND project_id = ${projectId} FOR SHARE`.execute(tx);
	if (placement.rows.length === 0) return rows;

	// Concurrent restores of this device run in repeatable read. If another
	// transaction changed the order after our snapshot, retry the entire read.
	await sql`INSERT INTO public.preview_restore_order (app_id, project_id, device_key, case_ids, expires_at)
		VALUES (${appId}, ${projectId}, ${key}, ${caseIds}::text[], CURRENT_TIMESTAMP + INTERVAL '7 days')
		ON CONFLICT (app_id, project_id, device_key) DO UPDATE
		SET (case_ids, expires_at) = (EXCLUDED.case_ids, EXCLUDED.expires_at)`.execute(
		tx,
	);
	if (!prior)
		await sql`DELETE FROM public.preview_restore_order WHERE ctid IN (
			SELECT ctid FROM public.preview_restore_order WHERE expires_at <= CURRENT_TIMESTAMP
			ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED
		)`.execute(tx);
	return ordered;
}
