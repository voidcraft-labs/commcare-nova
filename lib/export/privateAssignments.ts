import "server-only";
import { sql, type Transaction } from "kysely";
import {
	dataAccessLost,
	lockProjectDataGrant,
	type ProjectDataGrant,
} from "@/lib/auth/dataGrant";
import { NOVA_MCP_FLOOR_SCOPES } from "@/lib/auth-public";
import { resolveAppScopeInTransaction } from "@/lib/db/appAccess";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import { hqConnectionDigest, lockedConnection } from "@/lib/db/settings";
import {
	assignmentOperationScope,
	type DestinationOwnerAccess,
	readDestinationRowOwners,
	type TargetLookupRowOwners,
} from "@/lib/deployment/destinationRowOwners";
import {
	type InstallLookupBinding,
	readInstallLookupBinding,
} from "@/lib/deployment/installLookupRestore";
import type { LookupRowId, LookupTableId } from "@/lib/domain/lookupIds";
import type { LookupFixtureDataSnapshot } from "@/lib/lookup/types";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";

export interface AssignmentWitness {
	restore?: InstallLookupBinding;
	target: { server: string; domain: string };
	tables: readonly {
		tableId: LookupTableId;
		digest: string;
		localDigest: string;
	}[];
}
export async function authorizeAssignmentExport(
	tx: Transaction<AppDatabase>,
	scope: { appId: string; projectId: string; actorUserId: string },
	grant: ProjectDataGrant,
	target: { server: string; domain: string },
	purpose: DestinationOwnerAccess["purpose"] = "export",
	connectionDigest?: string,
) {
	const app = await resolveAppScopeInTransaction(
		tx,
		scope.appId,
		scope.actorUserId,
		"edit",
	);
	if (app.projectId !== scope.projectId) return dataAccessLost();
	const key = await lockProjectDataGrant(tx, scope.actorUserId, grant, [
		...NOVA_MCP_FLOOR_SCOPES,
		assignmentOperationScope(purpose),
	]);
	const settings = await lockedConnection(tx, scope.actorUserId);
	if (
		!settings?.commcare_username ||
		(connectionDigest !== undefined &&
			hqConnectionDigest(
				settings.commcare_username,
				settings.connection_epoch,
				target.server,
				target.domain,
			) !== connectionDigest) ||
		settings.commcare_server !== target.server ||
		!settings.approved_domains.some((d) => d.name === target.domain)
	)
		return dataAccessLost();
	// The app resolver holds the membership gate and its row. A removed
	// and subsequently re-granted membership cannot redeem the old plan.
	const member =
		purpose !== "export"
			? (
					await sql<{
						id: string;
						version: string;
					}>`SELECT id,xmin::text AS version FROM auth_member WHERE "organizationId"=${scope.projectId} AND "userId"=${scope.actorUserId}`.execute(
						tx,
					)
				).rows[0]
			: undefined;
	if (purpose !== "export" && !member) return dataAccessLost();
	return canonicalJsonDigest([
		...(member ? [member] : []),
		key,
		settings.commcare_username,
		settings.connection_epoch,
		target,
	]);
}
export async function readAssignmentCarriers(
	access: DestinationOwnerAccess,
	snapshot: LookupFixtureDataSnapshot,
	retainedTableIds?: ReadonlySet<string>,
) {
	const tables = snapshot.definitions.filter(
		(t) => t.workerAccess === "assigned" && t.hq?.managedBy !== "commcare-hq",
	);
	const witnesses: {
		tableId: LookupTableId;
		digest: string;
		localDigest: string;
	}[] = [];
	const owners = new Map<
		LookupTableId,
		Map<LookupRowId, TargetLookupRowOwners>
	>();
	const destinations = new Map<
		LookupTableId,
		Awaited<ReturnType<typeof readDestinationRowOwners>>
	>();
	for (const table of tables) {
		const read = await readDestinationRowOwners(access, table.id, {
			retainsNativeIds: retainedTableIds?.has(table.id),
		});
		witnesses.push({
			tableId: table.id,
			digest: read.digest,
			localDigest: read.localDigest,
		});
		owners.set(table.id, read.byRow);
		destinations.set(table.id, read);
	}
	const carried = new Map(snapshot.streamedTables);
	if (tables.length) {
		const sizes = await withAppTx(async (tx) => {
			await authorizeAssignmentExport(
				tx,
				access.scope,
				access.grant,
				access.target,
				access.purpose,
			);
			return sql<{ id: LookupTableId; row_count: number }>`
				SELECT t.id, t.row_count FROM lookup_tables t JOIN lookup_project_state s USING (project_id)
				WHERE t.project_id=${access.scope.projectId} AND t.id=ANY(${tables.map((t) => t.id)}::uuid[])
				AND s.revision=${snapshot.projectRevision}::bigint AND t.worker_access='assigned'
				AND (t.hq_remote_id IS NULL OR t.hq_taken_over_at IS NOT NULL)`.execute(
				tx,
			);
		});
		if (sizes.rows.length !== tables.length) return dataAccessLost();
		for (const table of sizes.rows)
			carried.set(table.id, { rowCount: table.row_count });
	}
	return {
		snapshot: { ...snapshot, streamedTables: carried },
		owners,
		destinations,
		witness: { target: access.target, tables: witnesses },
	};
}

export function installLookupWitness(
	access: DestinationOwnerAccess,
	targetAppId: string,
	tableIds: readonly LookupTableId[],
) {
	return readInstallLookupBinding(access, targetAppId, tableIds, (tx) =>
		authorizeAssignmentExport(tx, access.scope, access.grant, access.target),
	);
}

/** The bearer carries no retained authority. HQ and Nova can both change an
 * assignment after a file was prepared. Check both on every redemption. */
export async function verifyAssignmentWitness(
	access: DestinationOwnerAccess,
	witness: AssignmentWitness,
	retainsNativeIds?: boolean,
) {
	if (witness.restore) {
		const current = await installLookupWitness(
			access,
			witness.restore.targetAppId,
			witness.restore.tableIds,
		);
		if (current.digest !== witness.restore.digest) return dataAccessLost();
	}
	for (const item of witness.tables) {
		const current = await readDestinationRowOwners(access, item.tableId, {
			retainsNativeIds,
		});
		if (current.digest !== item.digest) return dataAccessLost();
	}
}
