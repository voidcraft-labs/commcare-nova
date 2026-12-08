import { sql, type Transaction } from "kysely";
import {
	dataAccessLost,
	lockProjectDataGrant,
	type ProjectDataGrant,
} from "@/lib/auth/dataGrant";
import { NOVA_MCP_FLOOR_SCOPES } from "@/lib/auth-public";
import type { AppDatabase } from "@/lib/db/pg";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { LookupError } from "../errors";
import type { LookupScope } from "../types";
import {
	authorizeLookupWriteInTransaction,
	lockLookupProjectState,
	lockLookupTableForUpdate,
	lookupTableRevisions,
} from "../writerTransaction";

export interface InventoryAccess {
	scope: LookupScope;
	tableId: LookupTableId;
	grant: ProjectDataGrant;
	reviewedDestination?: {
		server: string;
		domain: string;
		remoteId: string;
		connectionDigest: string;
		reviewId: string;
		requireReview(tx: Transaction<AppDatabase>): Promise<boolean>;
	};
}

/** A transfer can fill in exact row details without consuming the pending
 * prefix of an ordinary refresh. The visible generation has the normal scope. */
export function transferInventoryScope(scopeDigest: string): string {
	return canonicalJsonDigest(["lookup-transfer-inventory", scopeDigest]);
}

export function handBackInventoryScope(scopeDigest: string): string {
	return canonicalJsonDigest(["lookup-hand-back-inventory", scopeDigest]);
}

export async function lockInventoryScope(
	tx: Transaction<AppDatabase>,
	access: InventoryAccess,
	purpose: "read" | "transfer" | "hand-back" = "read",
) {
	const { scope, tableId, grant, reviewedDestination } = access;
	if (
		reviewedDestination &&
		(purpose !== "read" || !(await reviewedDestination.requireReview(tx)))
	)
		return dataAccessLost();
	const authority = await authorizeLookupWriteInTransaction(
		tx,
		scope,
		purpose === "read" ? "edit" : "delete",
	);
	const grantKey = await lockProjectDataGrant(tx, scope.actorId, grant, [
		...NOVA_MCP_FLOOR_SCOPES,
		"nova.hq.import",
		...(purpose === "read" && !reviewedDestination ? [] : ["nova.hq.write"]),
	]);
	await lockLookupProjectState(tx, authority);
	const table = await lockLookupTableForUpdate(
		tx,
		authority,
		tableId,
		null,
		"hq-refresh",
	);
	const origin =
		reviewedDestination !== undefined
			? {
					server: reviewedDestination.server,
					domain: reviewedDestination.domain,
					remoteId: reviewedDestination.remoteId,
				}
			: table.hq_remote_id &&
					table.hq_server &&
					table.hq_domain &&
					(table.hq_taken_over_at !== null) === (purpose === "hand-back")
				? {
						server: table.hq_server,
						domain: table.hq_domain,
						remoteId: table.hq_remote_id,
					}
				: undefined;
	if (!origin) return dataAccessLost();
	const member = await sql<{
		id: string;
		version: string;
	}>`SELECT id, xmin::text AS version FROM auth_member WHERE "userId"=${scope.actorId} AND "organizationId"=${scope.projectId}`.execute(
		tx,
	);
	const settings = await tx
		.selectFrom("user_settings")
		.select([
			"commcare_username",
			"connection_epoch",
			"commcare_server",
			"approved_domains",
			sql<boolean>`commcare_api_key <> ''`.as("configured"),
		])
		.where("user_id", "=", scope.actorId)
		.forShare()
		.executeTakeFirst();
	if (
		!settings?.configured ||
		settings.commcare_server !== origin.server ||
		!settings.approved_domains.some((x) => x.name === origin.domain)
	)
		return dataAccessLost();
	// The connection's version, which a save of the key renews, never the key.
	const connectionEpoch =
		reviewedDestination?.connectionDigest ?? settings.connection_epoch;
	const scopeDigest = canonicalJsonDigest([
		scope.projectId,
		scope.actorId,
		member.rows[0].id,
		member.rows[0].version,
		grantKey,
		table.id,
		origin.server,
		origin.domain,
		origin.remoteId,
		settings.commcare_username,
		connectionEpoch,
		...(reviewedDestination ? [reviewedDestination.reviewId] : []),
	]);
	return {
		authority,
		origin,
		table,
		scopeDigest,
		connectionEpoch,
		username: settings.commcare_username,
		revision: lookupTableRevisions(table).tableRevision,
	};
}

export function sourceChanged(): never {
	throw new LookupError(
		"conflict",
		"This table or its connection changed during the refresh. You can refresh it again.",
	);
}
