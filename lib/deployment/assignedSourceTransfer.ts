import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { sql, type Transaction } from "kysely";
import { z } from "zod";
import { HQ_LOOKUP_TABLE_ROWS_MAX_BYTES } from "@/lib/commcare/hq/bounds";
import { lookupDeviceRow } from "@/lib/commcare/hq/lookupCoverage";
import {
	assignedLookupRevisionBinding,
	type LookupRestoreCursor,
	lookupDeviceWitness,
	lookupRestoreCursorSchema,
	readLookupOwnershipRevision,
	readLookupWorkerRestore,
	stageFullWorkerLookupRows,
} from "@/lib/commcare/hq/lookupRestore";
import {
	readSelectedHqLookupRows,
	verifyHqLookupDefinition,
} from "@/lib/commcare/hq/lookupSource";
import { listHqLookupTables } from "@/lib/commcare/hq/lookupTables";
import {
	type LookupOwnerKind,
	lookupOwnerKinds,
} from "@/lib/commcare/hq/lookupWorkbook";
import { giveBackHeld } from "@/lib/commcare/hq/memoryMeter";
import { readTargetWorkerGroup } from "@/lib/commcare/hq/workerGroups";
import { findHqMobileWorkers } from "@/lib/commcare/hq/workers";
import { readLookupReferencingApps } from "@/lib/db/lookupReferenceEdges";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import { getHqCredentials } from "@/lib/db/settings";
import {
	type RowAssignee,
	rowAssigneeSchema,
} from "@/lib/lookup/assignmentVocabulary";
import { LookupError } from "@/lib/lookup/errors";
import {
	type InventoryAccess,
	lockInventoryScope,
} from "@/lib/lookup/generations/scope";
import { transferGeneration } from "@/lib/lookup/generations/transfer";
import {
	type ManagedTableReview,
	takeOverManagedLookupTableInTransaction,
} from "@/lib/lookup/managed";
import type {
	SourceAssignments,
	SourceRowAssignment,
} from "@/lib/lookup/sourceAssignments";
import {
	readWorkbookOwnerDirectory,
	readWorkbookOwnerObservationPage,
	type WorkbookAccess,
} from "@/lib/lookup/workbookUpload/store";
import { RUNTIME_CAPABILITIES } from "@/lib/runtimeCapabilities";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { canonicalLookupTable } from "./hqResourceBaseline";
import { observeUploadedLookupAssignments } from "./largeLookupWorkbookObservation";
import {
	type SelectedWorkbookEvidence,
	withFreshSelectedWorkbook,
} from "./managedLookupObservation";
import { withSourceBulkRead } from "./sourceReadBudget";
import {
	groupLookupMembersMatch,
	targetGroupFacts,
} from "./workerGroupBinding";

function missing(): never {
	throw new LookupError(
		"managed_in_hq",
		"Each row assignment needs one confirmed worker, group or place in the source project space. You can connect missing people, groups and places, or keep using the source table.",
	);
}
function changed(): never {
	throw new LookupError(
		"conflict",
		"The source or its worker access changed. You can refresh the table, download its current workbook and try again.",
	);
}
export const workbookWorkerRestoreBudget = {
	maxBytes: 64 * 1024 ** 3,
	deadlineMs: (RUNTIME_CAPABILITIES.cloudRunRequestSeconds - 30) * 1000,
};

const key = (kind: string, id: string) => JSON.stringify([kind, id]);

type SourceIdentityEvidence = Pick<
	SelectedWorkbookEvidence,
	"receipt" | "revision" | "scopeDigest"
>;

type SourcePrincipal = { kind: LookupOwnerKind; id: string };

function workbookPrincipals(owners: SelectedWorkbookEvidence["owners"]) {
	const wanted = new Map<string, SourcePrincipal>();
	for (const row of owners)
		for (const kind of lookupOwnerKinds)
			for (const { id } of row.owners[kind])
				wanted.set(key(kind, id), { kind, id });
	return wanted;
}

/** A name is never a reverse lookup key. Each source principal resolves to exactly
 * one live local principal through this same space's own immutable source IDs. */
async function mappedAudience(
	tx: Transaction<AppDatabase>,
	access: InventoryAccess,
	evidence: SourceIdentityEvidence,
	purpose: "read" | "transfer",
	wanted: ReadonlyMap<string, SourcePrincipal>,
) {
	const { scope, tableId } = access;
	const locked = await lockInventoryScope(tx, access, purpose);
	if (
		locked.scopeDigest !== evidence.scopeDigest ||
		locked.revision !== evidence.revision ||
		locked.table.hq_canonical?.digest !== evidence.receipt.contentDigest
	)
		return changed();
	const { server, domain } = locked.origin;
	const selected = sql`SELECT kind,id FROM jsonb_to_recordset(${JSON.stringify([...wanted.values()])}::jsonb) q(kind text,id text)`;
	const active = sql`SELECT d.id,d.app_id FROM app_deployments d JOIN apps a ON (d.project_id,d.app_id)=(a.project_id,a.id) WHERE d.project_id=${scope.projectId} AND d.server=${server} AND d.domain=${domain} AND d.state!='ended' AND a.deleted_at IS NULL`;
	const resources = await sql<{
		kind: LookupOwnerKind;
		remote: string;
		app: string | null;
		id: string;
	}>`WITH wanted AS (${selected}), active AS (${active}), principals AS (
  SELECT 'user' kind,r.remote_id remote,d.app_id app,p.uuid id FROM active d JOIN app_deployment_resources r ON r.deployment_id=d.id AND r.kind='worker' AND r.superseded_at IS NULL JOIN blueprint_entities p ON (p.app_id,p.uuid::text)=(d.app_id,r.nova_resource_id) AND p.kind='persona'
  UNION SELECT 'location',r.remote_id,d.app_id,p.id FROM active d JOIN app_deployment_resources r ON r.deployment_id=d.id AND r.kind='location' AND r.superseded_at IS NULL JOIN app_locations p ON (p.app_id,p.id::text)=(d.app_id,r.nova_resource_id) AND p.archived_at IS NULL
  UNION SELECT 'location',p.hq_location_id,a.id,p.id FROM apps a JOIN app_organization_state o ON o.app_id=a.id AND o.hq_server=${server} AND o.hq_domain=${domain} JOIN app_locations p ON p.app_id=a.id AND p.archived_at IS NULL WHERE a.project_id=${scope.projectId} AND a.deleted_at IS NULL
  UNION SELECT 'group',g.remote_id,NULL,g.group_id FROM worker_group_targets g WHERE g.project_id=${scope.projectId} AND g.server=${server} AND g.domain=${domain}
 ) SELECT p.* FROM principals p JOIN wanted w ON (w.kind,w.id)=(p.kind,p.remote) ORDER BY kind,remote,app,id`.execute(
		tx,
	);
	const principals = new Map<string, RowAssignee>();
	for (const r of resources.rows) {
		const k = key(r.kind, r.remote);
		if (principals.has(k)) return missing();
		const p = rowAssigneeSchema.safeParse(
			r.kind === "group"
				? { kind: "group", id: r.id }
				: {
						kind: r.kind === "location" ? "place" : "worker",
						appId: r.app,
						id: r.id,
					},
		);
		if (!p.success) return missing();
		principals.set(k, p.data);
	}
	if (principals.size !== wanted.size) return missing();
	const groups = [];
	for (const [remote, p] of principals)
		if (p.kind === "group") {
			const id = wanted.get(remote);
			if (!id) return missing();
			groups.push({
				remote: id.id,
				facts: await targetGroupFacts(
					tx,
					scope.projectId,
					p.id,
					server,
					domain,
				),
			});
		}
	const assignment = (
		row: SelectedWorkbookEvidence["owners"][number],
	): SourceRowAssignment => ({
		sourceId: row.rowId,
		principals: lookupOwnerKinds.flatMap((kind) =>
			row.owners[kind].map(
				(owner) => principals.get(key(kind, owner.id)) ?? missing(),
			),
		),
	});
	const flat = [...principals.values()].map((p) => ({
		kind: p.kind,
		id: p.id,
		app: p.kind === "group" ? null : p.appId,
	}));
	// Include mapped workers with zero rows too: revoking their last row must
	// produce an empty restore. A worker who would gain rows needs a real binding.
	const workers = await sql<{
		app: string;
		persona: string;
		remote: string | null;
		name: string | null;
		grants: string[];
		organization: string | null;
	}>`WITH RECURSIVE active AS (${active}),
  wanted AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(flat)}::jsonb) q(kind text,id uuid,app text)),
  people AS (SELECT p.app_id app,p.uuid persona,p.data #>> '{locations,primaryUuid}' place
    FROM apps a JOIN blueprint_entities p ON p.app_id=a.id AND p.kind='persona' WHERE a.project_id=${scope.projectId} AND a.deleted_at IS NULL),
  paths(app,persona,id,parent_id) AS (SELECT p.app,p.persona,l.id,l.parent_id FROM people p JOIN app_locations l ON l.app_id=p.app AND l.id::text=p.place AND l.archived_at IS NULL
    UNION SELECT s.app,s.persona,l.id,l.parent_id FROM paths s JOIN app_locations l ON l.app_id=s.app AND s.parent_id=l.id AND l.archived_at IS NULL),
  matches AS (SELECT w.kind,w.id,w.app source_app,p.app,p.persona FROM wanted w JOIN people p ON w.kind='worker' AND (w.app,w.id)=(p.app,p.persona)
    UNION SELECT w.kind,w.id,w.app source_app,m.app_id,m.persona_id FROM wanted w JOIN worker_group_members m ON w.kind='group' AND m.group_id=w.id AND m.project_id=${scope.projectId}
    UNION SELECT w.kind,w.id,w.app source_app,p.app,p.persona FROM wanted w JOIN paths p ON w.kind='place' AND (w.app,w.id)=(p.app,p.id)),
  remote AS (SELECT d.app_id app,r.nova_resource_id persona,r.remote_id id,r.pushed_identity name FROM active d JOIN app_deployment_resources r ON r.deployment_id=d.id AND r.kind='worker' AND r.superseded_at IS NULL)
  SELECT p.app,p.persona,r.id remote,r.name,ARRAY(SELECT jsonb_build_array(m.kind,m.source_app,m.id)::text FROM matches m WHERE (m.app,m.persona)=(p.app,p.persona) ORDER BY m.kind,m.id) grants,o.revision::text organization
  FROM people p LEFT JOIN remote r ON (r.app,r.persona)=(p.app,p.persona::text) LEFT JOIN app_organization_state o ON o.app_id=p.app
  WHERE r.id IS NOT NULL OR EXISTS(SELECT 1 FROM matches m WHERE (m.app,m.persona)=(p.app,p.persona)) ORDER BY p.app,p.persona,r.id`.execute(
		tx,
	);
	if (workers.rows.some((w) => !w.remote || !w.name)) return missing();
	return {
		assignment,
		groups,
		workers: workers.rows,
		digest: canonicalJsonDigest([
			scope.projectId,
			tableId,
			locked.scopeDigest,
			locked.revision,
			flat,
			groups,
			workers.rows,
		]),
	};
}

const reviewProof = z.strictObject({
	subject: z.string(),
	cursor: lookupRestoreCursorSchema,
	scope: z.string(),
	revision: z.string(),
	readers: z.string().nullable(),
	expires: z.number().int(),
});

function reviewMac(payload: string) {
	const secret = process.env.BETTER_AUTH_SECRET;
	if (!secret) return changed();
	return createHmac("sha256", secret)
		.update("nova/assigned-source-review/v1\0")
		.update(payload)
		.digest();
}

async function workbookReviewReaders(
	tx: Transaction<AppDatabase>,
	access: InventoryAccess,
) {
	const readers = await readLookupReferencingApps(tx, {
		projectId: access.scope.projectId,
		tableId: access.tableId,
	});
	return canonicalJsonDigest(readers.map(({ appId }) => appId).sort());
}

/** Start observing before the builder obtains the workbook. Restores only
 * expose worker-visible values, so equal rows can hide an owner-only swap. */
export async function beginSourceOwnershipReview(
	access: InventoryAccess,
	verifiedScope: string,
	subject: string,
	expectedGlobal: boolean,
	reviewReaders = true,
) {
	const read = async (tx: Transaction<AppDatabase>) => ({
		...(await lockInventoryScope(tx, access)),
		readers: reviewReaders ? await workbookReviewReaders(tx, access) : null,
	});
	const initial = await withAppTx(read);
	if (initial.scopeDigest !== verifiedScope) return changed();
	const { origin } = initial;
	const grant = await getHqCredentials(access.scope.actorId, origin.domain);
	if (
		!grant.ok ||
		grant.creds.server !== origin.server ||
		grant.creds.username !== initial.username
	)
		return changed();
	const tables = await listHqLookupTables(grant.creds, origin.domain);
	if ("success" in tables) return changed();
	const table = tables.find(
		({ id, tag, isGlobal }) =>
			id === origin.remoteId &&
			tag === initial.table.tag &&
			isGlobal === expectedGlobal,
	);
	if (!table) return changed();
	const revision = await readLookupOwnershipRevision(
		grant.creds,
		origin.domain,
		table,
		{
			binding: assignedLookupRevisionBinding(table),
			work: workbookWorkerRestoreBudget,
		},
	);
	if ("success" in revision) return changed();
	const current = await withAppTx(read);
	if (
		current.scopeDigest !== initial.scopeDigest ||
		current.revision !== initial.revision ||
		current.readers !== initial.readers
	)
		return changed();
	const payload = Buffer.from(
		JSON.stringify({
			subject,
			cursor: revision.cursor,
			scope: initial.scopeDigest,
			revision: initial.revision,
			readers: initial.readers,
			expires: Date.now() + 30 * 60_000,
		}),
	).toString("base64url");
	return `${payload}.${reviewMac(payload).toString("base64url")}`;
}

function assignedSourceReview(token: string, subject: string) {
	if (token.length > 2048) return changed();
	const [payload, encoded, extra] = token.split(".");
	if (!payload || !encoded || extra !== undefined) return changed();
	const signature = Buffer.from(encoded, "base64url");
	const expected = reviewMac(payload);
	if (
		signature.length !== expected.length ||
		!timingSafeEqual(signature, expected)
	)
		return changed();
	const decoded = reviewProof.parse(
		JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
	);
	if (decoded.subject !== subject || Date.now() >= decoded.expires)
		return changed();
	return decoded;
}

export function assignedSourceReviewCursor(token: string, subject: string) {
	return assignedSourceReview(token, subject).cursor;
}

/** Reuse the native workbook, worker restore and revision checks for each
 * use of the same ownership evidence. Keep the final audience check inside
 * the caller's write transaction. */
export async function withVerifiedSourceOwners<T>(
	access: InventoryAccess,
	purpose: "read" | "transfer",
	bytes: Buffer | UploadedSourceWorkbook,
	use: (
		tx: Transaction<AppDatabase>,
		latest: {
			locked: Awaited<ReturnType<typeof lockInventoryScope>>;
			receipt: SelectedWorkbookEvidence["receipt"];
			assignmentCursor: LookupRestoreCursor;
			assignments: SourceAssignments;
		},
	) => Promise<T>,
	options: {
		readonly startedAt: LookupRestoreCursor;
		readonly expectedGlobal?: true;
	},
): Promise<T> {
	if (!Buffer.isBuffer(bytes))
		return withVerifiedUploadedSourceOwners(
			access,
			purpose,
			bytes,
			use,
			options,
		);
	return withFreshSelectedWorkbook(access, bytes, purpose, async (evidence) => {
		const { table, receipt, credentials, signal } = evidence;
		if (table.isGlobal !== (options.expectedGlobal === true)) return changed();
		const binding = assignedLookupRevisionBinding(table);
		const initialRevision = await readLookupOwnershipRevision(
			credentials,
			receipt.domain,
			table,
			{ binding, cancel: signal },
		);
		if (
			"success" in initialRevision ||
			canonicalJsonDigest(initialRevision.indexedFields) !==
				canonicalJsonDigest(receipt.indexedFields)
		)
			return changed();
		const wanted = workbookPrincipals(evidence.owners);
		const before = await withAppTx(
			(tx) => mappedAudience(tx, access, evidence, purpose, wanted),
			{ isolationLevel: "repeatable read" },
		);
		for (const group of before.groups) {
			signal.throwIfAborted();
			const remote = await readTargetWorkerGroup(
				credentials,
				receipt.domain,
				group.remote,
			);
			if (!remote || !groupLookupMembersMatch(group.facts, remote))
				return missing();
		}
		const rowDigests = evidence.rows.map((row) => {
			const value = lookupDeviceRow(table, row);
			if (!value) return changed();
			return canonicalJsonDigest(value);
		});
		const ownerKeys = evidence.owners
			.map(before.assignment)
			.map((row) =>
				row.principals.map((p) =>
					JSON.stringify([p.kind, p.kind === "group" ? null : p.appId, p.id]),
				),
			);
		// The web user's empty fixture also observes index flags when no worker owns
		// any row. Each mapped mobile worker is checked independently, in source order.
		const probes = table.isGlobal ? [] : before.workers;
		for (const worker of probes) {
			signal.throwIfAborted();
			if (!worker.name) return missing();
			if (worker.remote) {
				const current = await findHqMobileWorkers(credentials, receipt.domain, [
					worker.name,
				]);
				if (
					"success" in current ||
					current.length !== 1 ||
					current[0].userId !== worker.remote ||
					current[0].username !== worker.name
				)
					return missing();
			}
			const observed = await readLookupWorkerRestore(
				credentials,
				receipt.domain,
				table,
				{
					username: worker.name,
					...(worker.remote ? { userId: worker.remote } : {}),
				},
				{ binding: before.digest, cancel: signal },
			);
			if (
				"success" in observed ||
				observed.read !== "full" ||
				observed.principal !== (worker.remote ? "commcare" : "web") ||
				(worker.remote && observed.workerId !== worker.remote) ||
				canonicalJsonDigest(observed.indexedFields) !==
					canonicalJsonDigest(receipt.indexedFields)
			)
				return changed();
			const granted = new Set(
				worker.grants.map((g) => JSON.stringify(JSON.parse(g))),
			);
			const expected = rowDigests.filter((_, i) =>
				ownerKeys[i].some((k) => granted.has(k)),
			);
			if (
				expected.length !== observed.rows.length ||
				expected.some(
					(digest, i) => digest !== canonicalJsonDigest(observed.rows[i]),
				)
			)
				return changed();
		}
		const ended = await readSelectedHqLookupRows(
			credentials,
			receipt.domain,
			table,
			{
				maxBytes: HQ_LOOKUP_TABLE_ROWS_MAX_BYTES,
				maxRows: evidence.rows.length,
				cancel: signal,
			},
		);
		if ("success" in ended || "kind" in ended) return changed();
		try {
			if (
				canonicalLookupTable(table, ended.rows).digest !==
					receipt.contentDigest ||
				ended.rows.some((row, i) => row.id !== evidence.rows[i]?.id)
			)
				return changed();
		} finally {
			giveBackHeld("text", ended.bytes);
		}
		if (
			await verifyHqLookupDefinition(credentials, receipt.domain, table, signal)
		)
			return changed();
		const finalRevision = await readLookupOwnershipRevision(
			credentials,
			receipt.domain,
			table,
			{
				binding,
				since: options.startedAt,
				cancel: signal,
			},
		);
		if ("success" in finalRevision || finalRevision.changed) return changed();
		return withAppTx(async (tx) => {
			const after = await mappedAudience(tx, access, evidence, purpose, wanted);
			if (after.digest !== before.digest) return changed();
			const locked = await lockInventoryScope(tx, access, purpose);
			return use(tx, {
				locked,
				receipt,
				assignmentCursor: finalRevision.cursor,
				assignments: evidence.owners.map(after.assignment),
			});
		});
	});
}

export function scopedSourceWorkbookUpload(
	access: InventoryAccess,
	purpose: "read" | "transfer",
	token: string,
	subject: string,
): WorkbookAccess {
	return {
		...access,
		purpose: purpose === "transfer" ? "takeover" : "source",
		review: token,
		async requireReview(tx) {
			const review = assignedSourceReview(token, subject);
			const locked = await lockInventoryScope(tx, access, purpose);
			return (
				locked.scopeDigest === review.scope &&
				locked.revision === review.revision &&
				(review.readers === null ||
					review.readers === (await workbookReviewReaders(tx, access)))
			);
		},
	};
}

type UploadedSourceWorkbook = {
	uploadId: string;
	access: WorkbookAccess;
};

async function withVerifiedUploadedSourceOwners<T>(
	access: InventoryAccess,
	purpose: "read" | "transfer",
	workbook: UploadedSourceWorkbook,
	use: (
		tx: Transaction<AppDatabase>,
		latest: {
			locked: Awaited<ReturnType<typeof lockInventoryScope>>;
			receipt: SelectedWorkbookEvidence["receipt"];
			assignmentCursor: LookupRestoreCursor;
			assignments: SourceAssignments;
		},
	) => Promise<T>,
	options: { startedAt: LookupRestoreCursor; expectedGlobal?: true },
): Promise<T> {
	return withSourceBulkRead(async (signal) => {
		const initial = await withAppTx((tx) =>
			lockInventoryScope(tx, access, purpose),
		);
		const { origin } = initial;
		const grant = await getHqCredentials(access.scope.actorId, origin.domain);
		if (
			!grant.ok ||
			grant.creds.server !== origin.server ||
			grant.creds.username !== initial.username
		)
			return changed();
		const credentials = grant.creds;
		const verified = await observeUploadedLookupAssignments(
			workbook.access,
			workbook.uploadId,
			{
				credentials,
				domain: origin.domain,
				tag: initial.table.tag,
				remoteId: origin.remoteId,
				signal,
				async authorizePage() {
					const current = await withAppTx((tx) =>
						lockInventoryScope(tx, access, purpose),
					);
					if (
						current.scopeDigest !== initial.scopeDigest ||
						current.revision !== initial.revision
					)
						return changed();
				},
			},
		);
		const { receipt, table } = verified;
		if (table.isGlobal !== (options.expectedGlobal === true)) return changed();
		const evidence = {
			receipt,
			scopeDigest: initial.scopeDigest,
			revision: initial.revision,
		};
		const directory = await withAppTx((tx) =>
			readWorkbookOwnerDirectory(
				tx,
				workbook.access,
				workbook.uploadId,
				verified.attempt,
			),
		);
		const wanted = new Map<string, SourcePrincipal>();
		for (const { kind, id } of directory) {
			const nativeKind = lookupOwnerKinds.find(
				(candidate) => candidate === kind,
			);
			if (!nativeKind) return changed();
			wanted.set(key(nativeKind, id), { kind: nativeKind, id });
		}
		const before = await withAppTx(
			(tx) => mappedAudience(tx, access, evidence, purpose, wanted),
			{
				isolationLevel: "repeatable read",
			},
		);
		for (const group of before.groups) {
			signal.throwIfAborted();
			const remote = await readTargetWorkerGroup(
				credentials,
				origin.domain,
				group.remote,
			);
			if (!remote || !groupLookupMembersMatch(group.facts, remote))
				return missing();
		}
		const readPage = (tx: Transaction<AppDatabase>, offset: number) =>
			readWorkbookOwnerObservationPage<
				SelectedWorkbookEvidence["owners"][number]["owners"]
			>(tx, workbook.access, workbook.uploadId, verified.attempt, offset);
		const binding = assignedLookupRevisionBinding(table);
		const initialRevision = await readLookupOwnershipRevision(
			credentials,
			origin.domain,
			table,
			{ binding, cancel: signal, work: workbookWorkerRestoreBudget },
		);
		if (
			"success" in initialRevision ||
			canonicalJsonDigest(initialRevision.indexedFields) !==
				canonicalJsonDigest(receipt.indexedFields)
		)
			return changed();
		if (!table.isGlobal) {
			const workers = before.workers.map((worker) => ({
				worker,
				hash: createHash("sha256"),
				count: 0,
			}));
			const byGrant = new Map<string, Set<(typeof workers)[number]>>();
			for (const expected of workers) {
				for (const grant of expected.worker.grants) {
					const assignment = JSON.stringify(JSON.parse(grant));
					const holders = byGrant.get(assignment) ?? new Set();
					holders.add(expected);
					byGrant.set(assignment, holders);
				}
			}
			let offset = 0;
			for (;;) {
				const page = await withAppTx((tx) => readPage(tx, offset));
				if (!page.length) break;
				for (const row of page) {
					if (row.ordinal !== offset++) return changed();
					const distinct = new Set<(typeof workers)[number]>();
					for (const principal of before.assignment(row).principals) {
						const granted = JSON.stringify([
							principal.kind,
							principal.kind === "group" ? null : principal.appId,
							principal.id,
						]);
						for (const worker of byGrant.get(granted) ?? [])
							distinct.add(worker);
					}
					for (const worker of distinct) {
						worker.hash.update(row.workerDigest);
						worker.count++;
					}
				}
			}
			if (offset !== receipt.rows) return changed();
			for (const expected of workers) {
				signal.throwIfAborted();
				const worker = expected.worker;
				if (!worker.name || !worker.remote) return missing();
				const current = await findHqMobileWorkers(credentials, origin.domain, [
					worker.name,
				]);
				if (
					"success" in current ||
					current.length !== 1 ||
					current[0].userId !== worker.remote ||
					current[0].username !== worker.name
				)
					return missing();
				const witness = lookupDeviceWitness();
				const observed = await stageFullWorkerLookupRows(
					credentials,
					origin.domain,
					table,
					{ username: worker.name, userId: worker.remote },
					{
						binding: before.digest,
						cancel: signal,
						work: workbookWorkerRestoreBudget,
					},
					witness.observe,
				);
				if (
					"success" in observed ||
					observed.read !== "full" ||
					observed.principal !== "commcare" ||
					observed.workerId !== worker.remote ||
					canonicalJsonDigest(observed.indexedFields) !==
						canonicalJsonDigest(receipt.indexedFields)
				)
					return changed();
				const recorded = witness.finish();
				if (
					recorded.count !== expected.count ||
					recorded.digest !== expected.hash.digest("hex")
				)
					return changed();
			}
		}
		if (
			await verifyHqLookupDefinition(credentials, origin.domain, table, signal)
		)
			return changed();
		const finalRevision = await readLookupOwnershipRevision(
			credentials,
			origin.domain,
			table,
			{
				binding,
				since: options.startedAt,
				work: workbookWorkerRestoreBudget,
				cancel: signal,
			},
		);
		if ("success" in finalRevision || finalRevision.changed) return changed();
		return withAppTx(async (tx) => {
			const after = await mappedAudience(tx, access, evidence, purpose, wanted);
			if (after.digest !== before.digest) return changed();
			const locked = await lockInventoryScope(tx, access, purpose);
			return use(tx, {
				locked,
				receipt,
				assignmentCursor: finalRevision.cursor,
				assignments: {
					rowCount: receipt.rows,
					async read(tx, offset) {
						return (await readPage(tx, offset)).map((row, i) => {
							if (row.ordinal !== offset + i) return changed();
							return after.assignment(row);
						});
					},
				},
			});
		});
	});
}

export async function transferAssignedSource(
	access: InventoryAccess,
	review: ManagedTableReview,
	bytes: Buffer | UploadedSourceWorkbook,
	startedAt: LookupRestoreCursor,
) {
	if (review.definition.hq?.source?.inventory !== "complete") return changed();
	return withVerifiedSourceOwners(
		access,
		"transfer",
		bytes,
		async (tx, { locked, receipt, assignmentCursor, assignments }) => {
			const generation = locked.table.active_generation_id
				? await transferGeneration(tx, access, "assigned")
				: undefined;
			await takeOverManagedLookupTableInTransaction(
				tx,
				locked.authority,
				access.tableId,
				review,
				new Date(),
				{
					sourceDigest: receipt.contentDigest,
					assignmentCursor,
					indexedFields: receipt.indexedFields,
					assignments,
					...(generation
						? { generation: { access, evidence: generation.evidence } }
						: {}),
				},
			);
		},
		{ startedAt },
	);
}
