import "server-only";
import { createHash } from "node:crypto";
import { sql, type Transaction } from "kysely";
import {
	dataAccessLost,
	lockProjectDataGrant,
	type ProjectDataGrant,
} from "@/lib/auth/dataGrant";
import { NOVA_MCP_FLOOR_SCOPES } from "@/lib/auth-public";
import { lookupNamedPrincipals } from "@/lib/commcare/hq/lookupOwners";
import type { LookupOwnerKind } from "@/lib/commcare/hq/lookupWorkbook";
import { readTargetWorkerGroup } from "@/lib/commcare/hq/workerGroups";
import { resolveAppScopeInTransaction } from "@/lib/db/appAccess";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import { getHqCredentials, lockedConnection } from "@/lib/db/settings";
import type { LookupRowId, LookupTableId } from "@/lib/domain/lookupIds";
import { LookupError } from "@/lib/lookup/errors";
import {
	canonicalJsonDigest,
	canonicalJsonText,
} from "@/lib/utils/canonicalJson";
import {
	groupLookupMembersMatch,
	targetGroupFacts,
} from "./workerGroupBinding";

export interface DestinationOwnerAccess {
	scope: { appId: string; projectId: string; actorUserId: string };
	grant: ProjectDataGrant;
	target: { server: string; domain: string };
	purpose?: "publish" | "export" | "hq-changes";
}
export function assignmentOperationScope(
	purpose: DestinationOwnerAccess["purpose"],
) {
	if (purpose === "publish") return "nova.hq.write";
	if (purpose === "hq-changes") return "nova.hq.import";
	return "nova.projects.data.export";
}

export interface TargetLookupRowOwners {
	users: string[];
	groups: string[];
	locations: string[];
}

interface IntendedOwner {
	row_id: LookupRowId;
	kind: "worker" | "place" | "group";
	principal_id: string;
	app_id: string | null;
	remote_id: string | null;
	name: string | null;
	token: string | null;
}
function missing(): never {
	throw new LookupError(
		"managed_in_hq",
		"One or more row assignments need a confirmed worker, group or place in this project space. You can check their bindings in Project data, then prepare this table again.",
	);
}

async function readOwnerState(
	tx: Transaction<AppDatabase>,
	access: DestinationOwnerAccess,
	tableId: LookupTableId,
	collect?: (row: IntendedOwner) => void,
	includeDormant = false,
) {
	const { scope, target, grant } = access;
	const app = await resolveAppScopeInTransaction(
		tx,
		scope.appId,
		scope.actorUserId,
		"edit",
	);
	if (app.projectId !== scope.projectId) return dataAccessLost();
	const grantKey = await lockProjectDataGrant(tx, scope.actorUserId, grant, [
		...NOVA_MCP_FLOOR_SCOPES,
		assignmentOperationScope(access.purpose),
	]);
	const key = await lockedConnection(tx, scope.actorUserId);
	if (
		!key ||
		key.commcare_server !== target.server ||
		!key.approved_domains.some((d) => d.name === target.domain)
	)
		return dataAccessLost();
	const table = await tx
		.selectFrom("lookup_tables")
		.select([
			"definition_revision",
			"rows_revision",
			"worker_access",
			"hq_server",
			"hq_taken_over_at",
		])
		.where("project_id", "=", scope.projectId)
		.where("id", "=", tableId)
		.forShare()
		.executeTakeFirst();
	if (
		(!includeDormant && table?.worker_access !== "assigned") ||
		!table ||
		(includeDormant && !table.hq_taken_over_at) ||
		(table.hq_server && !table.hq_taken_over_at)
	)
		return missing();
	// Hash the original canonical array incrementally. Outstanding downloads
	// keep the same witness, and a table with many assignment edges never
	// needs one string containing its entire owner inventory.
	const prefix = [
		scope,
		target,
		grantKey,
		app.role,
		app.baseSeq,
		key.connection_epoch,
		key.commcare_username,
		tableId,
		table,
	];
	const hash = createHash("sha256");
	hash.update(canonicalJsonText(prefix).slice(0, -1)).update(",[");
	const groupBindings = new Map<string, IntendedOwner>();
	let after: IntendedOwner | undefined;
	for (;;) {
		const page =
			await sql<IntendedOwner>`SELECT a.row_id,a.kind,a.principal_id,a.app_id,
		CASE WHEN a.kind='group' THEN g.remote_id WHEN a.kind='place' AND lp.id IS NOT NULL THEN coalesce(r.remote_id,p.hq_location_id) WHEN a.kind='worker' AND w.uuid IS NOT NULL THEN r.remote_id END remote_id,
		CASE WHEN a.kind='group' THEN g.confirmed_name WHEN a.kind='place' AND lp.id IS NOT NULL THEN coalesce(r.pushed_identity,p.site_code) WHEN a.kind='worker' AND w.uuid IS NOT NULL THEN r.pushed_identity END name,
		coalesce(r.push_token::text,g.xmin::text,p.xmin::text) token FROM lookup_row_assignments a
		LEFT JOIN apps b ON (b.project_id,b.id)=(a.project_id,a.app_id) AND b.deleted_at IS NULL
		LEFT JOIN blueprint_entities w ON a.kind='worker' AND w.kind='persona' AND (w.app_id,w.uuid)=(b.id,a.principal_id)
		LEFT JOIN app_locations lp ON a.kind='place' AND (lp.app_id,lp.id)=(b.id,a.principal_id) AND lp.archived_at IS NULL
		LEFT JOIN app_deployments d ON (d.project_id,d.app_id)=(b.project_id,b.id) AND d.server=${target.server} AND d.domain=${target.domain} AND d.state<>'ended'
		LEFT JOIN app_deployment_resources r ON r.deployment_id=d.id AND r.superseded_at IS NULL AND r.nova_resource_id=a.principal_id::text AND r.kind=(CASE a.kind WHEN 'place' THEN 'location' ELSE 'worker' END)
		LEFT JOIN worker_group_targets g ON a.kind='group' AND g.project_id=a.project_id AND g.group_id=a.principal_id AND g.server=${target.server} AND g.domain=${target.domain}
		LEFT JOIN app_organization_state org ON b.id=org.app_id AND org.hq_server=${target.server} AND org.hq_domain=${target.domain}
		LEFT JOIN app_locations p ON a.kind='place' AND p.app_id=org.app_id AND p.id=a.principal_id AND p.archived_at IS NULL
		WHERE a.project_id=${scope.projectId} AND a.table_id=${tableId}
		${
			after
				? sql`AND (a.row_id,a.kind,coalesce(a.app_id,''),a.principal_id) >
			(${after.row_id}::uuid,${after.kind},${after.app_id ?? ""},${after.principal_id}::uuid)`
				: sql``
		}
		ORDER BY a.row_id,a.kind,coalesce(a.app_id,''),a.principal_id LIMIT 512`.execute(
				tx,
			);
		for (const row of page.rows) {
			if (after) hash.update(",");
			hash.update(canonicalJsonText(row));
			if (row.kind === "group" && !groupBindings.has(row.principal_id))
				groupBindings.set(row.principal_id, row);
			collect?.(row);
			after = row;
		}
		if (page.rows.length < 512) break;
	}
	const groupFacts = [];
	for (const groupId of groupBindings.keys()) {
		groupFacts.push([
			groupId,
			await targetGroupFacts(
				tx,
				scope.projectId,
				groupId,
				target.server,
				target.domain,
			),
		] as const);
	}
	const digest = hash
		.update("],")
		.update(canonicalJsonText(groupFacts))
		.update("]")
		.digest("hex");
	return { groupBindings, groupFacts, digest };
}

/** The fixapi workbook accepts names. Verify that each exact spelling resolves
 * to the intended target ID, never to a namesake or another domain. Call again
 * immediately before a send or redemption and compare its witness. */
export async function readDestinationRowOwners(
	access: DestinationOwnerAccess,
	tableId: LookupTableId,
	options?: {
		retainsNativeIds?: boolean;
		namesForRows?: ReadonlySet<LookupRowId>;
		includeDormant?: boolean;
	},
) {
	const byRow = new Map<LookupRowId, TargetLookupRowOwners>();
	const idsByRow = new Map<LookupRowId, TargetLookupRowOwners>();
	const wanted = new Map<string, { id: string; name: string }>();
	const namedGroups = new Set<string>();
	const { target } = access;
	const collect = (row: IntendedOwner) => {
		const requireName =
			!options?.retainsNativeIds || options.namesForRows?.has(row.row_id);
		if (!row.remote_id || (requireName && !row.name)) return missing();

		const kind =
			row.kind === "worker"
				? "user"
				: row.kind === "place"
					? "location"
					: "group";
		const rawName = row.name ?? "";
		const suffix = `@${target.domain}.commcarehq.org`;
		if (requireName && kind === "user" && !rawName.endsWith(suffix))
			return missing();
		const name = kind === "user" ? rawName.slice(0, -suffix.length) : rawName;
		if (requireName) {
			if (kind === "group") namedGroups.add(row.principal_id);
			const key = JSON.stringify([kind, name]);
			const existing = wanted.get(key);
			if (existing && existing.id !== row.remote_id) return missing();
			if (!existing) wanted.set(key, { id: row.remote_id, name });
		}
		const ownerKey =
			kind === "user" ? "users" : kind === "group" ? "groups" : "locations";
		const named = byRow.get(row.row_id) ?? {
			users: [],
			groups: [],
			locations: [],
		};
		const identified = idsByRow.get(row.row_id) ?? {
			users: [],
			groups: [],
			locations: [],
		};
		if (!named[ownerKey].includes(name)) named[ownerKey].push(name);
		if (!identified[ownerKey].includes(row.remote_id))
			identified[ownerKey].push(row.remote_id);
		byRow.set(row.row_id, named);
		idsByRow.set(row.row_id, identified);
	};
	const start = await withAppTx(
		(tx) =>
			readOwnerState(tx, access, tableId, collect, options?.includeDormant),
		{ isolationLevel: "repeatable read" },
	);
	const creds = await getHqCredentials(access.scope.actorUserId, target.domain);
	if (!creds.ok || creds.creds.server !== target.server)
		return dataAccessLost();
	const remoteGroups = [];
	for (const [groupId, local] of start.groupFacts) {
		const binding = start.groupBindings.get(groupId);
		if (!binding?.remote_id) return missing();
		const actual = await readTargetWorkerGroup(
			creds.creds,
			target.domain,
			binding.remote_id,
		);
		if (
			!actual ||
			(namedGroups.has(groupId) && actual.name !== binding.name) ||
			!groupLookupMembersMatch(local, actual)
		)
			return missing();
		remoteGroups.push(actual);
	}
	const names = {
		user: new Set<string>(),
		group: new Set<string>(),
		location: new Set<string>(),
	};
	for (const key of wanted.keys()) {
		const [kind, name] = JSON.parse(key) as [LookupOwnerKind, string];
		names[kind].add(name);
	}
	const found = await lookupNamedPrincipals(creds.creds, target.domain, names);
	const current = new Map<string, Set<string>>();
	for (const principal of found) {
		const key = JSON.stringify([principal.kind, principal.name]);
		const values = current.get(key) ?? new Set();
		values.add(principal.id);
		current.set(key, values);
	}
	for (const [key, { id }] of wanted) {
		const ids = current.get(key);
		if (ids?.size !== 1 || !ids.has(id)) return missing();
	}
	const end = await withAppTx(
		(tx) =>
			readOwnerState(tx, access, tableId, undefined, options?.includeDormant),
		{
			isolationLevel: "repeatable read",
		},
	);
	if (end.digest !== start.digest) return missing();
	return {
		byRow,
		idsByRow,
		remoteGroups,
		localDigest: end.digest,
		digest: canonicalJsonDigest([start.digest, remoteGroups]),
	};
}

/** Called inside outbound admission, under the lookup Project and table locks. */
export async function destinationOwnerDigestInTransaction(
	tx: Transaction<AppDatabase>,
	access: DestinationOwnerAccess,
	tableId: LookupTableId,
) {
	// These bindings may belong to a sibling app. Its blueprint, deployment
	// and organization writers do not all use the lookup Project lock.
	const { scope, target } = access;
	const principals = sql`(SELECT a.app_id,a.kind,a.principal_id FROM lookup_row_assignments a
 WHERE a.project_id=${scope.projectId} AND a.table_id=${tableId} AND a.app_id IS NOT NULL
 UNION SELECT m.app_id,'worker',m.persona_id FROM lookup_row_assignments a JOIN worker_group_members m
 ON (m.project_id,m.group_id)=(a.project_id,a.principal_id)
 WHERE a.project_id=${scope.projectId} AND a.table_id=${tableId} AND a.kind='group')`;
	await sql`SELECT id FROM apps WHERE project_id=${scope.projectId} AND id IN (SELECT app_id FROM ${principals} p) ORDER BY id FOR SHARE`.execute(
		tx,
	);
	await sql`SELECT app_id FROM app_organization_state WHERE app_id IN (SELECT app_id FROM ${principals} p WHERE kind='place') ORDER BY app_id FOR SHARE`.execute(
		tx,
	);
	await sql`SELECT l.id FROM app_locations l JOIN ${principals} p ON p.kind='place' AND (l.app_id,l.id)=(p.app_id,p.principal_id) ORDER BY l.app_id,l.id FOR SHARE OF l`.execute(
		tx,
	);
	await sql`SELECT id FROM app_deployments WHERE project_id=${scope.projectId} AND server=${target.server} AND domain=${target.domain} AND state<>'ended' AND app_id IN (SELECT app_id FROM ${principals} p) ORDER BY id FOR SHARE`.execute(
		tx,
	);
	await sql`SELECT r.id FROM app_deployment_resources r JOIN app_deployments d ON r.deployment_id=d.id JOIN ${principals} p ON p.app_id=d.app_id AND r.nova_resource_id=p.principal_id::text AND r.kind=CASE p.kind WHEN 'place' THEN 'location' ELSE 'worker' END WHERE d.project_id=${scope.projectId} AND d.server=${target.server} AND d.domain=${target.domain} AND d.state<>'ended' AND r.superseded_at IS NULL ORDER BY r.id FOR SHARE OF r`.execute(
		tx,
	);
	return (await readOwnerState(tx, access, tableId)).digest;
}
