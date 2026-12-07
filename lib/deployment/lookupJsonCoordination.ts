import "server-only";

import { type Kysely, sql } from "kysely";
import { roleAllowsApp } from "@/lib/auth/projectRoles";
import { checkHqLookupJsonWrite } from "@/lib/commcare/hq/lookupJson";
import {
	COMMCARE_SERVER_IDS,
	type CommCareServer,
} from "@/lib/commcare/servers";
import { type AppDatabase, getAppDb, withAppTx } from "@/lib/db/pg";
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
	approveLookupJsonRewriteWindow,
	readLookupJsonDestination,
} from "./lookupJsonLedger";
import { sessionManagementGrant } from "./sessionManagementGrant";

export interface LookupRewriteTarget {
	readonly server: CommCareServer;
	readonly domain: string;
	readonly requestedAt: string;
	readonly changesExistingColumns?: boolean;
	readonly readerNames?: readonly string[];
}

export async function lookupRewriteReaders(
	db: Kysely<AppDatabase>,
	projectId: string,
	tableId: LookupTableId,
) {
	const apps = await db
		.selectFrom("lookup_table_references as refs")
		.innerJoin("apps", (join) =>
			join
				.onRef("apps.id", "=", "refs.app_id")
				.onRef("apps.project_id", "=", "refs.project_id"),
		)
		.where("refs.project_id", "=", projectId)
		.where("refs.table_id", "=", tableId)
		.select([
			"apps.id",
			"apps.app_name",
			"apps.mutation_seq",
			"apps.deleted_at",
		])
		.orderBy("apps.id")
		.execute();
	return {
		readerDigest: canonicalJsonDigest(
			apps.map(({ id, mutation_seq, deleted_at }) => [
				id,
				String(mutation_seq),
				deleted_at !== null,
			]),
		),
		readerNames: apps.map(({ app_name }) => app_name),
	};
}

export async function pendingLookupRewrites(
	scope: LookupScope,
	tableId: LookupTableId,
): Promise<LookupRewriteTarget[]> {
	if (!roleAllowsApp(scope.role, "edit")) return [];
	const db = await getAppDb();
	const requests = await db
		.selectFrom("lookup_json_destinations")
		.select(["server", "domain", "rewrite_window"])
		.where("project_id", "=", scope.projectId)
		.where("table_id", "=", tableId)
		.where(sql<boolean>`rewrite_window->>'actorId' = ${scope.actorId}`)
		.where(sql<boolean>`rewrite_window->>'expiresAt' IS NULL`)
		.orderBy("domain")
		.execute();
	return requests.flatMap(({ server, domain, rewrite_window: window }) => {
		const known = COMMCARE_SERVER_IDS.find((id) => id === server);
		return known && window
			? [
					{
						server: known,
						domain,
						requestedAt: window.requestedAt,
						changesExistingColumns: window.changesExistingColumns,
						readerNames: window.readerNames,
					},
				]
			: [];
	});
}

export async function startLookupRewrite(
	scope: LookupScope,
	tableId: LookupTableId,
	target: Pick<LookupRewriteTarget, "server" | "domain" | "requestedAt">,
	sessionId: string,
	minutes = 30,
): Promise<string | null> {
	if (!roleAllowsApp(scope.role, "edit")) return null;
	const { server, domain, requestedAt } = target;
	const grant = await getHqCredentials(scope.actorId, domain);
	if (!grant.ok || grant.creds.server !== server) return null;
	if ((await checkHqLookupJsonWrite(grant.creds, domain)) !== "confirmed")
		return null;
	const requireSession = sessionManagementGrant(scope.actorId, sessionId);
	return withAppTx(async (tx) => {
		await requireSession(tx);
		const [table] = await lockLookupTablesForPublishInTransaction(tx, scope, [
			tableId,
		]);
		const destination = await readLookupJsonDestination(
			tx,
			{
				projectId: scope.projectId,
				tableId,
				server,
				domain,
			},
			{ includeRows: false },
		);
		if (
			!table ||
			(!destination.retainedPolicy && !table.isGlobal) ||
			(table.hqServer === server &&
				table.hqDomain === domain &&
				!table.takenOver)
		)
			return null;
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
			return null;
		const { readerDigest } = await lookupRewriteReaders(
			tx,
			scope.projectId,
			tableId,
		);
		return approveLookupJsonRewriteWindow(
			tx,
			{ projectId: scope.projectId, tableId, server, domain },
			scope.actorId,
			grant.connectionDigest,
			requestedAt,
			table,
			readerDigest,
			minutes,
		);
	});
}
