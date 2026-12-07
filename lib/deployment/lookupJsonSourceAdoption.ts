import "server-only";

import { createHash } from "node:crypto";
import { sql, type Transaction } from "kysely";
import { z } from "zod";
import {
	type LookupOwnerKind,
	lookupOwnerKinds,
} from "@/lib/commcare/hq/lookupWorkbook";
import { lookupJsonRowDigest } from "@/lib/commcare/lookup/jsonRows";
import type { AppDatabase } from "@/lib/db/pg";
import {
	type LookupRowId,
	type LookupTableId,
	lookupRowIdSchema,
} from "@/lib/domain/lookupIds";
import { LookupError } from "@/lib/lookup/errors";
import type { InventoryRow } from "@/lib/lookup/generations/row";
import type { ManagedOriginWrite } from "@/lib/lookup/managed";
import type { LookupWriteAuthority } from "@/lib/lookup/writerTransaction";
import {
	type LookupJsonDestinationKey,
	type LookupJsonRetainedPolicy,
	readLookupJsonDestination,
} from "./lookupJsonLedger";
import {
	type LookupJsonLedgerRow,
	lookupJsonDefinitionDigest,
} from "./lookupJsonPlan";

const sourceDefinition = z.object({
	tag: z.string(),
	fields: z.array(
		z.object({ name: z.string(), properties: z.array(z.string()) }),
	),
	itemAttributes: z.array(z.string()),
	rowCount: z.number().int().nonnegative(),
});

function identityAlreadyManaged(): never {
	throw new LookupError(
		"managed_in_hq",
		"Another Project table already tracks these source identities. You can review the existing table in Project data before transferring management.",
	);
}

interface RetainedOwnerEdge {
	row_id: string;
	kind: string;
	app_id: string;
	principal_id: string;
	remote_id: string | null;
}

type LookupDestinationTarget = { server: string; domain: string };

function currentOwnerEdges(
	projectId: string,
	tableId: string,
	target: LookupDestinationTarget,
) {
	return sql<RetainedOwnerEdge>`SELECT a.row_id,a.kind,coalesce(a.app_id,'') AS app_id,a.principal_id,
			CASE WHEN a.kind='group' THEN g.remote_id
			     WHEN a.kind='worker' AND w.uuid IS NOT NULL THEN r.remote_id
			     WHEN a.kind='place' AND l.id IS NOT NULL THEN coalesce(r.remote_id, local.hq_location_id) END remote_id
			FROM lookup_row_assignments a
			LEFT JOIN apps b ON (b.project_id,b.id)=(a.project_id,a.app_id) AND b.deleted_at IS NULL
			LEFT JOIN blueprint_entities w ON a.kind='worker' AND w.kind='persona' AND (w.app_id,w.uuid)=(b.id,a.principal_id)
			LEFT JOIN app_locations l ON a.kind='place' AND (l.app_id,l.id)=(b.id,a.principal_id) AND l.archived_at IS NULL
			LEFT JOIN app_deployments d ON (d.project_id,d.app_id)=(b.project_id,b.id)
				AND d.server=${target.server} AND d.domain=${target.domain} AND d.state<>'ended'
			LEFT JOIN app_deployment_resources r ON r.deployment_id=d.id AND r.superseded_at IS NULL
				AND r.nova_resource_id=a.principal_id::text AND r.kind=CASE a.kind WHEN 'place' THEN 'location' ELSE 'worker' END
			LEFT JOIN worker_group_targets g ON a.kind='group' AND g.project_id=a.project_id AND g.group_id=a.principal_id
				AND g.server=${target.server} AND g.domain=${target.domain}
			LEFT JOIN app_organization_state o ON o.app_id=b.id AND o.hq_server=${target.server} AND o.hq_domain=${target.domain}
			LEFT JOIN app_locations local ON a.kind='place' AND (local.app_id,local.id)=(o.app_id,a.principal_id) AND local.archived_at IS NULL
			WHERE a.project_id=${projectId} AND a.table_id=${tableId}`;
}

/** Hash current local links in bounded pages independently of row values. */
export async function retainedLookupOwnerDigest(
	tx: Transaction<AppDatabase>,
	projectId: string,
	tableId: string,
	target: LookupDestinationTarget,
	observe?: (edge: RetainedOwnerEdge) => void,
) {
	const hash = createHash("sha256");
	let last: RetainedOwnerEdge | undefined;
	for (;;) {
		const rows = (
			await sql<RetainedOwnerEdge>`SELECT * FROM (${currentOwnerEdges(projectId, tableId, target)}) edge WHERE TRUE
			${
				last
					? sql`AND (row_id,kind,app_id,principal_id) >
				(${last.row_id}::uuid,${last.kind},${last.app_id},${last.principal_id}::uuid)`
					: sql``
			}
			ORDER BY row_id,kind,app_id,principal_id LIMIT 512`.execute(tx)
		).rows;
		for (const row of rows) {
			observe?.(row);
			hash
				.update(
					JSON.stringify([
						row.row_id,
						row.kind,
						row.app_id,
						row.principal_id,
						row.remote_id,
					]),
				)
				.update("\n");
		}
		last = rows.at(-1);
		if (rows.length < 512) return hash.digest("hex");
	}
}

/** Ownership can disappear from Nova when a builder removes the row. The
 * destination still keeps its original owner IDs until that exact native
 * row is deleted. Edits to surviving assignments still need a native carrier. */
export async function verifyRetainedOwnerEdges(
	tx: Transaction<AppDatabase>,
	projectId: string,
	tableId: string,
	target: LookupDestinationTarget,
	policy: LookupJsonRetainedPolicy,
	currentDigest?: string,
	allowUnmapped = false,
) {
	if (!policy.settledOwnerEdges)
		return (
			(currentDigest ??
				(await retainedLookupOwnerDigest(tx, projectId, tableId, target))) ===
			policy.ownerDigest
		);
	// A worker or place can be linked from more than one local app. The
	// fixture is granted to its native ID once. Keep unbound local links
	// and retained unmapped native links distinct so neither can be lost.
	const localIdentity = sql`CASE WHEN remote_id IS NULL OR principal_id IS NULL
		THEN jsonb_build_array(app_id, principal_id) END`;
	const mismatch = await sql`
		WITH prior AS (
			SELECT ledger.row_id, edge->>0 AS kind, edge->>1 AS app_id,
				(edge->>2)::uuid AS principal_id, edge->>3 AS remote_id
			FROM lookup_json_destination_rows ledger
			JOIN lookup_rows local USING (project_id, table_id)
			CROSS JOIN LATERAL jsonb_array_elements(ledger.retained_owner_edges) AS edge
			WHERE ledger.project_id=${projectId} AND ledger.table_id=${tableId}
				AND ledger.server=${target.server} AND ledger.domain=${target.domain}
				AND local.id=ledger.row_id
				AND (NOT ${allowUnmapped} OR edge->>2 IS NOT NULL)
		), current AS (${currentOwnerEdges(projectId, tableId, target)}),
		expected AS (SELECT row_id, kind, remote_id, ${localIdentity} AS local FROM prior),
		actual AS (SELECT row_id, kind, remote_id, ${localIdentity} AS local FROM current)
		SELECT 1 FROM (
			(SELECT * FROM expected EXCEPT SELECT * FROM actual)
			UNION ALL
			(SELECT * FROM actual EXCEPT SELECT * FROM expected)
		) moved LIMIT 1`.execute(tx);
	return mismatch.rows.length === 0;
}

/** The exact native assignments before a coordinated value and owner edit.
 * Use the destination rows because a completed row operation may have already
 * inserted a new row without owners or removed an old row. */
export async function readSettledLookupOwnerEdges(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	observe: (edge: RetainedOwnerEdge) => void,
) {
	const hash = createHash("sha256");
	let last: (RetainedOwnerEdge & { ordinal: string }) | undefined;
	for (;;) {
		const { rows } = await sql<RetainedOwnerEdge & { ordinal: string }>`
			SELECT ledger.row_id, owner.edge->>0 AS kind, owner.edge->>1 AS app_id,
				owner.edge->>2 AS principal_id, owner.edge->>3 AS remote_id, owner.ordinal
			FROM lookup_json_destination_rows ledger
			CROSS JOIN LATERAL jsonb_array_elements(ledger.retained_owner_edges)
				WITH ORDINALITY AS owner(edge, ordinal)
			WHERE ledger.project_id=${key.projectId} AND ledger.table_id=${key.tableId}
				AND ledger.server=${key.server} AND ledger.domain=${key.domain}
				${
					last
						? sql`AND (ledger.row_id, owner.ordinal) > (${last.row_id}::uuid, ${last.ordinal}::bigint)`
						: sql``
				}
			ORDER BY ledger.row_id, owner.ordinal LIMIT 512
		`.execute(tx);
		for (const edge of rows) {
			observe(edge);
			hash.update(JSON.stringify(edge)).update("\n");
		}
		last = rows.at(-1);
		if (rows.length < 512) return hash.digest("hex");
	}
}

/** Compare native owner identities for surviving rows by their Nova mapping.
 * Aliases that map to the same native owner grant the same access. Rows
 * removed from Nova keep their old owners until the separate row delete. */
export async function readRetainedAssignmentChanges(
	tx: Transaction<AppDatabase>,
	projectId: string,
	tableId: LookupTableId,
	target: LookupDestinationTarget,
) {
	const changes = await sql<{ row_id: LookupRowId; missing_binding: boolean }>`
		WITH expected AS (
			SELECT ledger.row_id, edge->>0 AS kind, edge->>3 AS remote_id
			FROM lookup_json_destination_rows ledger
			JOIN lookup_rows local ON
				(local.project_id,local.table_id,local.id)=(ledger.project_id,ledger.table_id,ledger.row_id)
			CROSS JOIN LATERAL jsonb_array_elements(ledger.retained_owner_edges) AS edge
			WHERE ledger.project_id=${projectId} AND ledger.table_id=${tableId}
				AND ledger.server=${target.server} AND ledger.domain=${target.domain}
		), current AS (
			SELECT row_id,kind,remote_id FROM (${currentOwnerEdges(projectId, tableId, target)}) mapped
		), changes AS (
			(SELECT * FROM expected EXCEPT SELECT * FROM current)
			UNION ALL
			(SELECT * FROM current EXCEPT SELECT * FROM expected)
		)
		SELECT row_id, bool_or(remote_id IS NULL) AS missing_binding FROM changes
		GROUP BY row_id ORDER BY row_id`.execute(tx);
	return changes.rows;
}

async function captureSettledOwnerEdges(
	tx: Transaction<AppDatabase>,
	projectId: string,
	tableId: string,
	target: LookupDestinationTarget,
	selected?: readonly LookupRowId[],
) {
	await sql`
		WITH by_row AS (
			SELECT row_id, jsonb_agg(jsonb_build_array(kind,app_id,principal_id,remote_id)
				ORDER BY kind,app_id,principal_id) AS edges
			FROM (${currentOwnerEdges(projectId, tableId, target)}) current GROUP BY row_id
		)
		UPDATE lookup_json_destination_rows ledger SET retained_owner_edges=coalesce(
			(SELECT edges FROM by_row WHERE by_row.row_id=ledger.row_id), '[]'::jsonb)
		WHERE ledger.project_id=${projectId} AND ledger.table_id=${tableId}
			AND ledger.server=${target.server} AND ledger.domain=${target.domain}
			AND ${
				selected
					? sql`ledger.row_id=ANY(${selected}::uuid[])`
					: sql`ledger.row_id IN (SELECT row_id FROM by_row)`
			}`.execute(tx);
}

/** Record only the rows explicitly verified after an assignment workbook. */
export async function recordVerifiedLookupAssignmentEdges(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	expected: {
		operationId: string;
		ownerDigest: string;
		rows: readonly LookupRowId[];
		ownershipCursor: NonNullable<LookupJsonRetainedPolicy["ownershipCursor"]>;
	},
) {
	const held = await readLookupJsonDestination(tx, key, {
		lock: true,
		includeRows: false,
	});
	const policy = held.retainedPolicy;
	if (
		!policy?.settledOwnerEdges ||
		held.open?.kind !== "update-assignments" ||
		held.open.id !== expected.operationId ||
		held.open.ownerDigest !== expected.ownerDigest ||
		(await retainedLookupOwnerDigest(tx, key.projectId, key.tableId, key)) !==
			expected.ownerDigest
	)
		return false;
	await captureSettledOwnerEdges(
		tx,
		key.projectId,
		key.tableId,
		key,
		expected.rows,
	);
	const { needsRestoreVerification: _, ...retained } = policy;
	await tx
		.updateTable("lookup_json_destinations")
		.set({
			retained_policy: JSON.stringify({
				...retained,
				ownerDigest: expected.ownerDigest,
				ownershipCursor: expected.ownershipCursor,
			}),
		})
		.where("project_id", "=", key.projectId)
		.where("table_id", "=", key.tableId)
		.where("server", "=", key.server)
		.where("domain", "=", key.domain)
		.executeTakeFirstOrThrow();
	return true;
}

/** Compare the reviewed workbook's exact remote row and owner IDs to the
 * last settled ledger. A worker restore alone cannot distinguish equal rows. */
export async function retainedWorkbookAssignmentDigest(
	tx: Transaction<AppDatabase>,
	projectId: string,
	tableId: LookupTableId,
	target: LookupDestinationTarget,
	rows: readonly LookupJsonLedgerRow[],
	policy: LookupJsonRetainedPolicy,
	overrides?: ReadonlyMap<
		string,
		Readonly<Record<LookupOwnerKind, readonly string[]>>
	>,
) {
	const owners = new Map<string, Record<LookupOwnerKind, Set<string>>>();
	let complete = true;
	const observe = (edge: RetainedOwnerEdge) => {
		if (!edge.remote_id) {
			complete = false;
			return;
		}
		const row = owners.get(edge.row_id) ?? {
			user: new Set(),
			group: new Set(),
			location: new Set(),
		};
		const kind =
			edge.kind === "worker"
				? "user"
				: edge.kind === "place"
					? "location"
					: "group";
		row[kind].add(edge.remote_id);
		owners.set(edge.row_id, row);
	};
	if (policy.settledOwnerEdges)
		await readSettledLookupOwnerEdges(
			tx,
			{ ...target, projectId, tableId },
			observe,
		);
	else await retainedLookupOwnerDigest(tx, projectId, tableId, target, observe);
	if (!complete) return undefined;
	const digest = createHash("sha256").update("[");
	let overridden = 0;
	for (const [index, row] of rows.entries()) {
		const replacement = overrides?.get(row.novaRowId);
		if (replacement) overridden++;
		const assigned = replacement ?? owners.get(row.novaRowId);
		if (index) digest.update(",");
		digest.update(
			JSON.stringify([
				row.remoteId,
				lookupOwnerKinds.map((kind) => [
					kind,
					assigned ? [...assigned[kind]].sort() : [],
				]),
			]),
		);
		owners.delete(row.novaRowId);
	}
	return owners.size || (overrides && overrides.size !== overridden)
		? undefined
		: digest.update("]").digest("hex");
}

export async function readInlineLookupSourceRows(
	tx: Transaction<AppDatabase>,
	scope: LookupWriteAuthority,
	tableId: LookupTableId,
	nativeRows: readonly InventoryRow[],
) {
	const retained = await tx
		.selectFrom("lookup_rows")
		.select(["id", "hq_row_id", "hq_sort_key"])
		.where("project_id", "=", scope.projectId)
		.where("table_id", "=", tableId)
		.orderBy("order_key")
		.orderBy("id")
		.limit(nativeRows.length + 1)
		.execute();
	if (
		retained.length !== nativeRows.length ||
		retained.some(
			(row, index) =>
				row.hq_row_id !== nativeRows[index].sourceId ||
				(row.hq_sort_key !== null &&
					row.hq_sort_key !== nativeRows[index].sortKey),
		)
	)
		throw new LookupError(
			"managed_in_hq",
			"The source row identities have changed. You can refresh the table in Project data before reviewing it again.",
		);
	return retained;
}

export function retainedLookupPolicyOf(
	global: boolean,
	fields: readonly string[],
	indexedFields: readonly string[],
	indexedDeclarations?: readonly number[],
	ownershipCursor?: LookupJsonRetainedPolicy["ownershipCursor"],
) {
	if (global && !indexedFields.length && !ownershipCursor) return undefined;
	const declarations =
		indexedDeclarations ??
		fields.flatMap((name, i) => (indexedFields.includes(name) ? [i] : []));
	return {
		global,
		indexedDeclarations: declarations,
		indexedFieldSequence: declarations.map((ordinal) => fields[ordinal]).sort(),
		ownershipCursor,
		...(ownershipCursor && { assignmentEvidence: true as const }),
	};
}

/** No operation is sent to HQ here. The reviewed global inventory already
 * holds exact identities, ranks and contents. Record those against the
 * local rows as they are materialized in the same ownership transaction
 * so the first publishing edit can update the same native rows. */
export async function beginLookupJsonSourceAdoption(
	tx: Transaction<AppDatabase>,
	scope: LookupWriteAuthority,
	tableId: LookupTableId,
	origin: ManagedOriginWrite,
) {
	const canonical = sourceDefinition.parse(origin.canonical);
	const key = {
		projectId: scope.projectId,
		server: origin.server,
		domain: origin.domain,
		tableId,
	};
	const columnKey = {
		project_id: key.projectId,
		server: key.server,
		domain: key.domain,
		table_id: key.tableId,
	};
	const held = await readLookupJsonDestination(tx, key, {
		lock: true,
		includeRows: false,
	});
	if (held.open || held.pendingFixtureActivation || held.rewriteWindow)
		throw new LookupError(
			"conflict",
			"This table has a publish in progress. You can finish or recover it before transferring management.",
		);
	const remoteTableId = origin.remoteId;
	const other = await tx
		.selectFrom("lookup_json_destinations")
		.select("table_id")
		.where("project_id", "=", key.projectId)
		.where("server", "=", key.server)
		.where("domain", "=", key.domain)
		.where("remote_table_id", "=", remoteTableId)
		.where("table_id", "<>", key.tableId)
		.executeTakeFirst();
	if (other) return identityAlreadyManaged();
	const definitionDigest = lookupJsonDefinitionDigest(canonical);
	if (held.revision === null)
		await tx
			.insertInto("lookup_json_destinations")
			.values({
				...columnKey,
				remote_table_id: remoteTableId,
				tag: canonical.tag,
				definition_digest: definitionDigest,
				created_by: scope.actorId,
			})
			.execute();
	else {
		await tx
			.updateTable("lookup_json_destinations")
			.set({
				remote_table_id: remoteTableId,
				tag: canonical.tag,
				definition_digest: definitionDigest,
				revision: sql`revision + 1`,
				updated_at: new Date(),
				inventory_comparison: null,
				verified_publish_binding: null,
				write_batch_binding: null,
				may_have_live_readers: true,
			})
			.where("project_id", "=", key.projectId)
			.where("server", "=", key.server)
			.where("domain", "=", key.domain)
			.where("table_id", "=", key.tableId)
			.executeTakeFirstOrThrow();
		await tx
			.deleteFrom("lookup_json_destination_rows")
			.where("project_id", "=", key.projectId)
			.where("server", "=", key.server)
			.where("domain", "=", key.domain)
			.where("table_id", "=", key.tableId)
			.execute();
	}
	let seen = 0;
	const rows: LookupJsonLedgerRow[] = [];
	async function write() {
		if (!rows.length) return;
		const inserted = await tx
			.insertInto("lookup_json_destination_rows")
			.values(
				rows.map(({ novaRowId, remoteId, sortKey, digest }) => ({
					...columnKey,
					row_id: lookupRowIdSchema.parse(novaRowId),
					remote_row_id: remoteId,
					sort_key: sortKey,
					digest,
				})),
			)
			.onConflict((conflict) => conflict.doNothing())
			.returning("row_id")
			.execute();
		if (inserted.length !== rows.length) return identityAlreadyManaged();
		rows.length = 0;
	}
	return {
		async observe(novaRowId: string, nativeRow: InventoryRow) {
			if (nativeRow.sortKey === undefined || seen++ >= canonical.rowCount)
				throw new LookupError(
					"conflict",
					"Nova needs the exact source rows before transferring management.",
				);
			rows.push({
				novaRowId,
				remoteId: nativeRow.sourceId,
				sortKey: nativeRow.sortKey,
				digest: lookupJsonRowDigest({
					fields: nativeRow.fields,
					itemAttributes: nativeRow.attributes,
				}),
			});
			if (rows.length >= 128) await write();
		},
		async finish(policy?: Omit<LookupJsonRetainedPolicy, "ownerDigest">) {
			if (seen !== canonical.rowCount)
				throw new LookupError(
					"conflict",
					"The source row count changed. You can review the refreshed table.",
				);
			await write();
			const ownerDigest = policy
				? await retainedLookupOwnerDigest(tx, scope.projectId, tableId, origin)
				: undefined;
			if (policy?.assignmentEvidence)
				await captureSettledOwnerEdges(tx, scope.projectId, tableId, origin);
			await tx
				.updateTable("lookup_json_destinations")
				.set({
					retained_policy: policy
						? JSON.stringify({
								...policy,
								ownerDigest,
								...(policy.assignmentEvidence && { settledOwnerEdges: true }),
							})
						: null,
				})
				.where((eb) => eb.and(columnKey))
				.executeTakeFirstOrThrow();
		},
	};
}
