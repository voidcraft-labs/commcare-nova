import "server-only";
import { sql, type Transaction } from "kysely";
import {
	dataAccessLost,
	lockProjectDataGrant,
	type ProjectDataGrant,
} from "@/lib/auth/dataGrant";
import { NOVA_MCP_FLOOR_SCOPES } from "@/lib/auth-public";
import {
	stageFullWorkerLookupTables,
	type WorkerLookupRow,
} from "@/lib/commcare/hq/lookupRestore";
import {
	type HqLookupTable,
	listHqLookupTables,
} from "@/lib/commcare/hq/lookupTables";
import { findHqMobileWorkers } from "@/lib/commcare/hq/workers";
import { withFixtureIndex } from "@/lib/commcare/lookup/row";
import { resolveAppScopeInTransaction } from "@/lib/db/appAccess";
import { loadAppInTransaction } from "@/lib/db/canonicalCommitKernel";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import { getHqCredentials, lockedConnection } from "@/lib/db/settings";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import { personaSchema, uuidSchema } from "@/lib/domain";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import { authorizeAgentScopeInTransaction } from "@/lib/lookup/agentService";
import { LookupError } from "@/lib/lookup/errors";
import { readLookupFixtureDataInTransaction } from "@/lib/lookup/fixtureSnapshot";
import {
	chargeDeviceFixture,
	DEVICE_FIXTURE_BYTES,
} from "@/lib/lookup/fixtureValues";
import {
	currentLookupSourceDefinition,
	requiresLookupProjection,
	workerLookupUnavailable,
} from "@/lib/lookup/source";
import type {
	LookupAgentWriteScope,
	LookupFixtureDataSnapshot,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import {
	type WorkerRestoreScope,
	workerRestoreScope,
} from "@/lib/preview/engine/restoreScope";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	fixtureIndexFailure,
	fixtureIndexReads,
	hasUnobservedFixtureShape,
	readInlineFixtureIndex,
	readsUnobservedFixtureShape,
} from "./lookupFixtureIndex";
import { workerFixtureRowBinder } from "./workerLookupRows";

export interface WorkerProjectionAccess {
	scope: { appId: string; projectId: string; actorUserId: string };
	grant:
		| ProjectDataGrant
		| { kind: "architect"; authority: LookupAgentWriteScope };
	personaUuid?: string;
	target?: { server: string; domain: string; workerId?: string };
	purpose?: "preview" | "export";
}
function unavailable(name: string): never {
	throw new LookupError("managed_in_hq", workerLookupUnavailable(name));
}

async function lockWorkerAccess(
	tx: Transaction<AppDatabase>,
	access: WorkerProjectionAccess,
) {
	const { grant } = access;
	const { appId, projectId, actorUserId } = access.scope;
	const scope = { appId, projectId, actorUserId };
	const selected = uuidSchema.optional().safeParse(access.personaUuid);
	if (!selected.success) return dataAccessLost();
	const personaUuid = selected.data;
	const result = await resolveAppScopeInTransaction(
		tx,
		scope.appId,
		scope.actorUserId,
		access.purpose === "export" ? "edit" : "view",
	);
	if (result.projectId !== scope.projectId) return dataAccessLost();
	let grantKey: readonly string[];
	if (grant.kind === "architect") {
		const a = grant.authority;
		if (
			access.purpose === "export" ||
			!a.chatRunHolder ||
			a.projectId !== scope.projectId ||
			a.actorId !== scope.actorUserId
		)
			return dataAccessLost();
		/* A worker projection is a read: a Project viewer may read this
		 * data, and the run's own holder already proves an editing run. The
		 * build gates (a reviewed plan, an open workspace) guard writes, so
		 * a build may evaluate its forms before its plan's review ends. */
		await authorizeAgentScopeInTransaction(tx, a, "view");
		const bound = a.ordinaryAuthoring
			? await tx
					.selectFrom("authoring_sessions")
					.select("app_id")
					.where("id", "=", a.ordinaryAuthoring.sessionId)
					.executeTakeFirst()
			: a.designSessionId
				? await tx
						.selectFrom("design_sessions")
						.select("app_id")
						.where("id", "=", a.designSessionId)
						.executeTakeFirst()
				: { app_id: a.appId };
		if (bound?.app_id !== scope.appId) return dataAccessLost();
		grantKey = ["architect", a.chatRunHolder.runId, a.chatRunHolder.nonce];
	} else
		grantKey = await lockProjectDataGrant(
			tx,
			scope.actorUserId,
			grant,
			access.purpose === "export"
				? [...NOVA_MCP_FLOOR_SCOPES, "nova.projects.data.export"]
				: NOVA_MCP_FLOOR_SCOPES,
		);
	const row =
		personaUuid === undefined
			? undefined
			: await tx
					.selectFrom("blueprint_entities")
					.select("data")
					.where("app_id", "=", scope.appId)
					.where("uuid", "=", personaUuid)
					.where("kind", "=", "persona")
					.executeTakeFirst();
	if (personaUuid !== undefined && !row) return dataAccessLost();
	const persona = row && personaSchema.parse(row.data);
	const revisions = await sql<{
		places: string;
		project: string;
		membership: string;
	}>`SELECT
		(SELECT revision::text FROM app_organization_state WHERE app_id=${scope.appId} FOR SHARE) AS places,
		(SELECT revision::text FROM lookup_project_state WHERE project_id=${scope.projectId} FOR SHARE) AS project,
		(SELECT id || '/' || xmin::text FROM auth_member WHERE "userId"=${scope.actorUserId} AND "organizationId"=${scope.projectId}) AS membership`.execute(
		tx,
	);
	return {
		worker: {
			appId: scope.appId,
			personaUuid,
			primaryPlace: persona?.locations?.primaryUuid,
		},
		principal: canonicalJsonDigest([
			scope,
			personaUuid ?? null,
			persona?.locations ?? null,
			result.baseSeq,
			revisions.rows[0],
		]),
		digest: canonicalJsonDigest([
			scope,
			personaUuid ?? null,
			grantKey,
			result.baseSeq,
			result.role,
			revisions.rows[0],
		]),
	};
}

/** A live deployment's exact worker mapping is the only bridge from a local
 * persona to a handset identity. Equal usernames on other spaces grant nothing. */
export async function assertWorkerTargetBinding(
	tx: Transaction<AppDatabase>,
	access: WorkerProjectionAccess,
) {
	const locked = await lockWorkerAccess(tx, access);
	const { scope, target, personaUuid } = access;
	if (!target) return dataAccessLost();
	const settings = await lockedConnection(tx, scope.actorUserId);
	if (
		!settings?.commcare_username ||
		settings.commcare_server !== target.server ||
		!settings.approved_domains.some((d) => d.name === target.domain)
	)
		return dataAccessLost();
	if (access.purpose === "export" && !personaUuid) return dataAccessLost();
	const rows = await sql<{
		deployment: string;
		endings: number;
		workerId: string | null;
		username: string | null;
		push: string | null;
	}>`
		SELECT d.id::text deployment,d.endings,r.remote_id "workerId",r.pushed_identity username,r.push_token::text push
		FROM app_deployments d LEFT JOIN app_deployment_resources r ON r.deployment_id=d.id AND r.kind='worker'
		AND r.nova_resource_id=${personaUuid ?? null} AND r.superseded_at IS NULL
		WHERE d.app_id=${scope.appId} AND d.project_id=${scope.projectId} AND d.server=${target.server}
		AND d.domain=${target.domain} AND d.state<>'ended' FOR SHARE OF d`.execute(
		tx,
	);
	const row = rows.rows[0];
	if (
		rows.rows.length !== 1 ||
		!row ||
		(personaUuid && (!row.username || !row.workerId)) ||
		(target.workerId && target.workerId !== row.workerId)
	)
		return dataAccessLost();
	const worker =
		personaUuid && row.username && row.workerId
			? { username: row.username, userId: row.workerId }
			: { username: settings.commcare_username };
	return {
		worker,
		principal: canonicalJsonDigest([
			locked.principal,
			target.server,
			target.domain,
			row,
			settings.commcare_username,
			settings.connection_epoch,
		]),
		digest: canonicalJsonDigest([
			locked.digest,
			target.server,
			target.domain,
			row,
			settings.commcare_username,
			settings.connection_epoch,
		]),
	};
}

// A local table on a named destination is readable only after its own
// deployment ledger maps the Project table to an actual target table.
async function lookupTableBinding(
	tx: Transaction<AppDatabase>,
	access: TargetedWorkerProjectionAccess,
	definition: LookupTableDefinition,
) {
	const source = requiresLookupProjection(definition.hq)
		? definition.hq
		: undefined;
	const { target } = access;
	if (
		source &&
		source.server === target.server &&
		source.domain === target.domain
	)
		return { tableId: source.remoteId, revision: null };
	const { rows } = await sql<{
		id: string;
		revision: string;
	}>`SELECT r.remote_id id, r.push_token::text revision
   FROM app_deployments d JOIN app_deployment_resources r ON d.id=r.deployment_id
   WHERE d.project_id=${access.scope.projectId} AND d.app_id=${access.scope.appId} AND d.server=${target.server} AND d.domain=${target.domain}
     AND d.state<>'ended' AND r.superseded_at IS NULL AND r.kind='lookup-table' AND r.nova_resource_id=${definition.id}
   FOR SHARE OF d,r`.execute(tx);
	if (rows.length !== 1 || !rows[0].id) return unavailable(definition.name);
	return { tableId: rows[0].id, revision: rows[0].revision };
}

type WorkerTarget = NonNullable<WorkerProjectionAccess["target"]>;
type TargetedWorkerProjectionAccess = WorkerProjectionAccess & {
	target: WorkerTarget;
};
type WorkerTargetBinding = Awaited<
	ReturnType<typeof assertWorkerTargetBinding>
>;

function tablesByTag(tables: readonly HqLookupTable[]) {
	const tags = new Map<string, HqLookupTable | null>();
	for (const table of tables)
		tags.set(table.tag, tags.has(table.tag) ? null : table);
	return tags;
}

async function readRemoteWorkerTables(
	access: WorkerProjectionAccess,
	target: WorkerTarget,
	requests: readonly { index: number; definition: LookupTableDefinition }[],
	remaining: { bytes: number },
	groupBinding?: WorkerTargetBinding,
) {
	const selected = { ...access, target };
	const failed = (): never => {
		if (requests[0]) return unavailable(requests[0].definition.name);
		throw new LookupError(
			"managed_in_hq",
			"Nova couldn't read the groups delivered to this worker. You can check their connection and try again.",
		);
	};
	const { initial, bound } = await withAppTx(
		async (tx) => {
			const initial = await assertWorkerTargetBinding(tx, selected);
			if (groupBinding && groupBinding.digest !== initial.digest)
				return dataAccessLost();
			const bound = [];
			for (const request of requests) {
				const definition = currentLookupSourceDefinition(request.definition);
				bound.push({
					...request,
					definition,
					binding: await lookupTableBinding(tx, selected, definition),
				});
			}
			return { initial, bound };
		},
		{ isolationLevel: "repeatable read" },
	);
	const response = await getHqCredentials(
		access.scope.actorUserId,
		target.domain,
	);
	if (!response.ok || response.creds.server !== target.server) return failed();
	const { creds } = response;
	const readTables = async () => {
		const list = await listHqLookupTables(creds, target.domain);
		if ("success" in list) return failed();
		return tablesByTag(list);
	};
	const before = bound.length
		? await readTables()
		: new Map<string, HqLookupTable>();
	if (initial.worker.userId) {
		const result = await findHqMobileWorkers(creds, target.domain, [
			initial.worker.username,
		]);
		if (
			"success" in result ||
			result.length !== 1 ||
			result[0].userId !== initial.worker.userId ||
			result[0].username !== initial.worker.username
		)
			return failed();
	}
	const fixtures = new Map<
		string,
		{ table: HqLookupTable; stages: ((row: WorkerLookupRow) => void)[] }
	>();
	const reads = bound.map(({ index, definition, binding }) => {
		const table = before.get(definition.tag);
		if (
			!table ||
			table.id !== binding.tableId ||
			table.fields.length !== definition.columns.length ||
			table.fields.some((name, i) => name !== definition.columns[i].wireName)
		)
			return unavailable(definition.name);
		const bind = workerFixtureRowBinder(definition);
		const rows: ReturnType<typeof bind>[] = [];
		const stage = (incoming: Parameters<typeof bind>[0]) => {
			const row = bind(incoming);
			chargeDeviceFixture(
				128 + Buffer.byteLength(JSON.stringify(row)),
				remaining,
			);
			rows.push(row);
		};
		const fixture = fixtures.get(table.tag);
		if (fixture) fixture.stages.push(stage);
		else fixtures.set(table.tag, { table, stages: [stage] });
		return { index, definition, binding, table, rows };
	});
	const proof = await stageFullWorkerLookupTables(
		creds,
		target.domain,
		initial.worker,
		[...fixtures.values()].map(({ table, stages }) => ({
			table,
			stage(row) {
				for (const stage of stages) stage(row);
			},
		})),
		{
			groups: groupBinding !== undefined,
			binding: canonicalJsonDigest([
				initial.digest,
				reads.map(({ definition, binding }) => [
					definition.id,
					binding.tableId,
					definition.definitionRevision,
				]),
			]),
		},
	);
	if ("success" in proof) {
		for (const { definition } of reads) fixtureIndexFailure(proof, definition);
		return failed();
	}
	if (
		proof.principal !== (access.personaUuid ? "commcare" : "web") ||
		(initial.worker.userId && proof.workerId !== initial.worker.userId)
	)
		return failed();
	const after = reads.length
		? await readTables()
		: new Map<string, HqLookupTable>();
	return {
		selected,
		workerDigest: initial.digest,
		reads: reads.map(({ index, definition, binding, table, rows }) => {
			const current = after.get(table.tag);
			const indexedFields = proof.indexFieldsByTag.get(table.tag);
			if (
				!current ||
				indexedFields === undefined ||
				canonicalJsonDigest(current) !== canonicalJsonDigest(table)
			)
				return unavailable(definition.name);
			return {
				index,
				definition,
				rows,
				projected: withFixtureIndex(definition, new Set(indexedFields)),
				digest: canonicalJsonDigest(binding),
				principal: canonicalJsonDigest([
					initial.principal,
					definition.id,
					binding.tableId,
					proof.principal,
					proof.workerId,
					indexedFields,
					table,
				]),
			};
		}),
		...(groupBinding && {
			groups: proof.groups,
			workerId: proof.workerId,
			principal: proof.principal,
		}),
	};
}

/** Transaction-bound confirmation for a server consumer that fetched the
 * worker's restore before opening its write or evidence-read transaction.
 * The closure pins the actual grant and target mappings and is never serialized. */
export type WorkerProjectionGrantCheck = (
	tx: Transaction<AppDatabase>,
) => Promise<void>;
const projectionGrants = new WeakMap<
	LookupFixtureDataSnapshot,
	WorkerProjectionGrantCheck
>();
export function workerProjectionGrant(
	snapshot: LookupFixtureDataSnapshot,
): WorkerProjectionGrantCheck {
	const check = projectionGrants.get(snapshot);
	if (!check) return dataAccessLost();
	return check;
}

/** Every value here is a real worker fixture. The owner inventory, a name
 * supplied by an editor and the first page of a restore cannot stand in for it. */
export async function readWorkerLookupProjection(
	access: WorkerProjectionAccess,
	tableIds: readonly LookupTableId[],
	includeGroups = false,
): Promise<
	LookupFixtureDataSnapshot & {
		workerBinding: string;
		groupScope?: WorkerRestoreScope;
	}
> {
	const initial = await withAppTx(
		async (tx) => {
			const authority = await lockWorkerAccess(tx, access);
			const explicit = access.target
				? await assertWorkerTargetBinding(tx, access)
				: undefined;
			const remaining = { bytes: DEVICE_FIXTURE_BYTES };
			const snapshot = await readLookupFixtureDataInTransaction(
				tx,
				access.scope.projectId,
				tableIds,
				{ ...authority.worker, remoteAssignments: !!access.target },
				remaining,
			);
			const inspectIndex = snapshot.definitions.some(hasUnobservedFixtureShape);
			const app =
				(includeGroups && !explicit) || inspectIndex
					? await loadAppInTransaction(tx, access.scope.appId)
					: undefined;
			const doc =
				inspectIndex && app
					? hydratePersistedBlueprint(app.blueprint)
					: undefined;
			const indexRefs = doc && {
				refs: extractLookupReferenceTargets(doc),
				behavior: fixtureIndexReads(doc),
			};
			const groupScope =
				includeGroups && !explicit && app
					? await workerRestoreScope(tx, {
							appId: access.scope.appId,
							projectId: access.scope.projectId,
							blueprint: app.blueprint,
							identity: {
								actorUserId: access.scope.actorUserId,
								personaUuid: access.personaUuid,
								ownerId: access.personaUuid ?? access.scope.actorUserId,
							},
						})
					: undefined;
			if (includeGroups && !explicit && !groupScope) return dataAccessLost();
			return {
				authority,
				explicit,
				snapshot,
				remaining,
				groupScope,
				indexRefs,
			};
		},
		{ isolationLevel: "repeatable read" },
	);
	const rowsByTable = new Map(initial.snapshot.rowsByTable);
	const definitions = [...initial.snapshot.definitions];
	const principals = [
		initial.authority.principal,
		initial.explicit?.principal ?? null,
	];
	let groupScope = initial.groupScope;
	const targets = new Map<
		string,
		{
			target: WorkerTarget;
			tables: { index: number; definition: LookupTableDefinition }[];
			groups?: WorkerTargetBinding;
		}
	>();
	const targetKey = ({ server, domain, workerId }: WorkerTarget) =>
		JSON.stringify([server, domain, workerId ?? null]);
	if (includeGroups && initial.explicit && access.target)
		targets.set(targetKey(access.target), {
			target: access.target,
			tables: [],
			groups: initial.explicit,
		});
	const indexChecks: WorkerProjectionGrantCheck[] = [];
	const reads: {
		access: TargetedWorkerProjectionAccess;
		definition: LookupTableDefinition;
		digest: string;
	}[] = [];
	const workers: { access: TargetedWorkerProjectionAccess; digest: string }[] =
		[];
	for (const [index, definition] of definitions.entries())
		if (
			requiresLookupProjection(definition.hq) ||
			(access.target && definition.workerAccess === "assigned")
		) {
			const target = access.target ?? definition.hq;
			if (!target) return unavailable(definition.name);
			const key = targetKey(target);
			const group = targets.get(key);
			if (group) group.tables.push({ index, definition });
			else targets.set(key, { target, tables: [{ index, definition }] });
		} else if (
			initial.indexRefs &&
			readsUnobservedFixtureShape(
				definition,
				initial.indexRefs.refs,
				initial.indexRefs.behavior,
				rowsByTable.get(definition.id),
			)
		) {
			const rows = rowsByTable.get(definition.id);
			if (!rows) return unavailable(definition.name);
			const observed = await readInlineFixtureIndex(
				access.scope.actorUserId,
				definition,
				rows,
			);
			definitions[index] = observed.definition;
			indexChecks.push(observed.check);
			principals.push(
				canonicalJsonDigest([
					observed.connectionDigest,
					observed.definition.columns.map((c) => c.index ?? null),
				]),
			);
		}
	for (const { target, tables, groups } of targets.values()) {
		const projection = await readRemoteWorkerTables(
			access,
			target,
			tables,
			initial.remaining,
			groups,
		);
		workers.push({
			access: projection.selected,
			digest: projection.workerDigest,
		});
		if (projection.groups && projection.workerId) {
			groupScope = {
				groups: projection.groups,
				ownerIds: [
					...new Set([
						projection.workerId,
						...projection.groups.map(({ id }) => id),
					]),
				],
			};
			principals.push(
				canonicalJsonDigest([
					projection.workerId,
					projection.principal,
					projection.groups,
				]),
			);
		}
		for (const {
			index,
			rows,
			definition,
			projected,
			principal,
			digest,
		} of projection.reads) {
			rowsByTable.set(definition.id, rows);
			definitions[index] = projected;
			principals.push(principal);
			reads.push({ access: projection.selected, definition, digest });
		}
	}
	if (groupScope)
		chargeDeviceFixture(
			Buffer.byteLength(JSON.stringify(groupScope)),
			initial.remaining,
		);

	const check: WorkerProjectionGrantCheck = async (tx) => {
		const now = await lockWorkerAccess(tx, access);
		for (const confirm of indexChecks) await confirm(tx);
		if (now.digest !== initial.authority.digest) return dataAccessLost();
		if (
			initial.explicit &&
			(await assertWorkerTargetBinding(tx, access)).digest !==
				initial.explicit.digest
		)
			return dataAccessLost();
		for (const worker of workers)
			if (
				(await assertWorkerTargetBinding(tx, worker.access)).digest !==
				worker.digest
			)
				return dataAccessLost();
		for (const read of reads)
			if (
				canonicalJsonDigest(
					await lookupTableBinding(tx, read.access, read.definition),
				) !== read.digest
			)
				return dataAccessLost();
	};
	await withAppTx(check);
	const projected = {
		...initial.snapshot,
		definitions,
		rowsByTable,
		workerBinding: canonicalJsonDigest(principals),
		...(groupScope && { groupScope }),
	};
	projectionGrants.set(projected, check);
	return projected;
}
