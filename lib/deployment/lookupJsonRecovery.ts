import "server-only";

import { roleAllowsApp } from "@/lib/auth/projectRoles";
import { checkHqLookupJsonWrite } from "@/lib/commcare/hq/lookupJson";
import {
	COMMCARE_SERVER_IDS,
	type CommCareServer,
} from "@/lib/commcare/servers";
import { getAppDb, withAppTx } from "@/lib/db/pg";
import {
	getHqCredentials,
	hqConnectionDigest,
	lockedConnection,
} from "@/lib/db/settings";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import { lockLookupTablesForPublishInTransaction } from "@/lib/lookup/managed";
import type { LookupScope } from "@/lib/lookup/types";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	hqLookupJsonPort,
	inspectLookupJsonCreateChoice,
} from "./lookupJsonExecutor";
import {
	readLookupJsonDestination,
	selectLookupJsonCreateInTransaction,
} from "./lookupJsonLedger";
import { sessionManagementGrant } from "./sessionManagementGrant";
import { LOOKUP_JSON_HOLD_MS } from "./store";

export async function interruptedLookupCreates(
	scope: LookupScope,
	tableId: LookupTableId,
) {
	if (!roleAllowsApp(scope.role, "edit")) return [];
	const db = await getAppDb();
	const rows = await db
		.selectFrom("lookup_json_operations")
		.select(["server", "domain", "kind"])
		.where("project_id", "=", scope.projectId)
		.where("table_id", "=", tableId)
		.where("state", "=", "review")
		.where("kind", "in", ["create-row", "create-table"])
		.orderBy("domain")
		.execute();
	return rows.flatMap((row) => {
		const server = COMMCARE_SERVER_IDS.find((id) => id === row.server);
		return server === undefined
			? []
			: [
					{
						server,
						domain: row.domain,
						kind: row.kind === "create-row" ? "row" : "table",
					} as const,
				];
	});
}

export interface LookupCreateSelection {
	readonly server: CommCareServer;
	readonly domain: string;
	readonly remoteId?: string;
	readonly reviewDigest?: string;
}

const unavailable: { readonly ok: false; readonly message: string } = {
	ok: false,
	message:
		"Nova couldn’t verify that CommCare HQ resource. You can check its exact ID and your connection, then review it again.",
};

/** Record a reviewed identity locally. Direct publish and the manual installer
 * use this decision after verifying the definition and full ordered inventory. */
export async function recoverLookupCreate(
	scope: LookupScope,
	tableId: LookupTableId,
	selection: LookupCreateSelection,
	sessionId: string,
) {
	if (!roleAllowsApp(scope.role, "edit")) return unavailable;
	const { domain, server, remoteId, reviewDigest } = selection;
	const key = { projectId: scope.projectId, tableId, server, domain };
	const requireSession = sessionManagementGrant(scope.actorId, sessionId);
	const db = await getAppDb();
	const held = await readLookupJsonDestination(db, key);
	const { open } = held;
	if (open?.state !== "review") return unavailable;
	const remaining =
		open.admittedAt.getTime() + LOOKUP_JSON_HOLD_MS - Date.now();
	if (remaining > 0) {
		const minutes = Math.ceil(remaining / 60_000);
		return {
			ok: false,
			message: `CommCare HQ may still be finishing the request. You can review the resource in about ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
		} as const;
	}
	const grant = await getHqCredentials(scope.actorId, domain);
	if (!grant.ok || grant.creds.server !== server) return unavailable;
	const permission = await checkHqLookupJsonWrite(grant.creds, domain);
	if (permission !== "confirmed") return unavailable;
	const candidate = await inspectLookupJsonCreateChoice(
		hqLookupJsonPort(grant.creds, domain, 0),
		held,
		remoteId,
	);
	if (!candidate) return unavailable;
	const digest = canonicalJsonDigest([
		key,
		scope.actorId,
		grant.connectionDigest,
		held.revision,
		open.id,
		open.selectedRemoteId ?? null,
		candidate,
	]);
	if (reviewDigest !== undefined && digest !== reviewDigest) return unavailable;
	return withAppTx(async (tx) => {
		await requireSession(tx);
		const [table] = await lockLookupTablesForPublishInTransaction(tx, scope, [
			tableId,
		]);
		if (
			!table ||
			table.isGlobal !== (held.retainedPolicy?.global ?? true) ||
			(table.hqServer === server &&
				table.hqDomain === domain &&
				!table.takenOver)
		)
			return unavailable;
		const current = await lockedConnection(tx, scope.actorId);
		if (
			!current?.commcare_username ||
			current.commcare_server !== server ||
			!current.approved_domains.some(({ name }) => name === domain) ||
			hqConnectionDigest(
				current.commcare_username,
				current.connection_epoch,
				server,
				domain,
			) !== grant.connectionDigest
		)
			return unavailable;
		const destination = await readLookupJsonDestination(tx, key, {
			lock: true,
			includeRows: false,
		});
		if (
			destination.revision !== held.revision ||
			destination.open?.id !== open.id ||
			destination.open.state !== "review" ||
			destination.open.selectedRemoteId !== open.selectedRemoteId
		)
			return unavailable;
		if (reviewDigest === undefined)
			return {
				ok: true,
				kind: "review",
				candidate,
				reviewDigest: digest,
			} as const;
		return (await selectLookupJsonCreateInTransaction(
			tx,
			key,
			open.id,
			candidate.remoteId,
			scope.actorId,
		))
			? ({ ok: true, kind: "selected" } as const)
			: unavailable;
	});
}
