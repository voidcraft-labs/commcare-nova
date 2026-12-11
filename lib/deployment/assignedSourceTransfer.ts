import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { sql, type Transaction } from "kysely";
import { z } from "zod";
import { workbookOwnerDirectoryProofSchema } from "@/lib/commcare/hq/lookupOwners";
import {
	assignedLookupRevisionBinding,
	type LookupRestoreCursor,
	lookupDeviceWitness,
	lookupRestoreCursorSchema,
	readLookupOwnershipRevision,
	stageFullWorkerLookupRows,
} from "@/lib/commcare/hq/lookupRestore";
import {
	type LookupSourceWitness,
	verifyHqLookupDefinition,
} from "@/lib/commcare/hq/lookupSource";
import { listHqLookupTables } from "@/lib/commcare/hq/lookupTables";
import {
	type LookupOwnerKind,
	lookupOwnerKinds,
	workbookIndexesMatchRestore,
} from "@/lib/commcare/hq/lookupWorkbook";
import { readTargetWorkerGroup } from "@/lib/commcare/hq/workerGroups";
import { readLookupReferencingApps } from "@/lib/db/lookupReferenceEdges";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import { getHqCredentials } from "@/lib/db/settings";
import {
	type RowAssignee,
	rowAssigneeSchema,
} from "@/lib/lookup/assignmentVocabulary";
import { LookupError } from "@/lib/lookup/errors";
import type { InventoryRow } from "@/lib/lookup/generations/row";
import {
	type InventoryAccess,
	lockInventoryScope,
} from "@/lib/lookup/generations/scope";
import { transferGeneration } from "@/lib/lookup/generations/transfer";
import {
	type ManagedTableReview,
	takeOverManagedLookupTableInTransaction,
} from "@/lib/lookup/managed";
import { managedCanonicalSchema } from "@/lib/lookup/managedRules";
import type {
	SourceAssignments,
	SourceRowAssignment,
} from "@/lib/lookup/sourceAssignments";
import {
	beginOrResumeWorkbookRecovery,
	finishWorkbookRecovery,
	lookupWorkbookRecoveryIsConfirmed,
	readWorkbookOwnerObservationPage,
	verifiedWorkbookOwnerIds,
	type WorkbookAccess,
} from "@/lib/lookup/workbookUpload/store";
import { RUNTIME_CAPABILITIES } from "@/lib/runtimeCapabilities";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	observeUploadedLookupAssignments,
	pauseThrottledWorkbookCheck,
} from "./largeLookupWorkbookObservation";
import {
	beginLookupJsonSourceAdoption,
	readInlineLookupSourceRows,
	retainedLookupPolicyOf,
} from "./lookupJsonSourceAdoption";
import { openWorkbookOwnerDirectory } from "./lookupWorkbookOwnerDirectory";
import { inventoryRow } from "./managedInventory";
import type { SelectedWorkbookEvidence } from "./managedLookupObservation";
import { stageWorkbookInventory } from "./recoverWorkbookInventory";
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
export class LookupSourceReviewMovedError extends LookupError {
	constructor() {
		super(
			"conflict",
			"The source table or worker access no longer matches the review. You can refresh the source inventory in Check source access, then open a review of the table and download its current workbook.",
		);
	}
}

function changed(): never {
	throw new LookupSourceReviewMovedError();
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

/** Map the workbook's original native owner IDs without using names as local keys. */
export async function mapReviewedWorkbookOwners(
	tx: Transaction<AppDatabase>,
	workbook: WorkbookAccess,
	uploadId: string,
	attempt: string,
	{ server, domain }: { server: string; domain: string },
	allowUnmapped = false,
) {
	const selected = await verifiedWorkbookOwnerIds(
		tx,
		workbook,
		uploadId,
		attempt,
	);
	const { scope } = workbook;
	const active = sql`SELECT d.id,d.app_id FROM app_deployments d JOIN apps a ON (d.project_id,d.app_id)=(a.project_id,a.id) WHERE d.project_id=${scope.projectId} AND d.server=${server} AND d.domain=${domain} AND d.state!='ended' AND a.deleted_at IS NULL`;
	const resources = await sql<{
		kind: LookupOwnerKind | null;
		remote: string | null;
		app: string | null;
		id: string | null;
	}>`WITH wanted AS (${selected}), active AS (${active}), principals AS (
  SELECT 'user' kind,r.remote_id remote,d.app_id app,p.uuid id FROM active d JOIN app_deployment_resources r ON r.deployment_id=d.id AND r.kind='worker' AND r.superseded_at IS NULL JOIN blueprint_entities p ON (p.app_id,p.uuid::text)=(d.app_id,r.nova_resource_id) AND p.kind='persona'
  UNION SELECT 'location',r.remote_id,d.app_id,p.id FROM active d JOIN app_deployment_resources r ON r.deployment_id=d.id AND r.kind='location' AND r.superseded_at IS NULL JOIN app_locations p ON (p.app_id,p.id::text)=(d.app_id,r.nova_resource_id) AND p.archived_at IS NULL
  UNION SELECT 'location',p.hq_location_id,a.id,p.id FROM apps a JOIN app_organization_state o ON o.app_id=a.id AND o.hq_server=${server} AND o.hq_domain=${domain} JOIN app_locations p ON p.app_id=a.id AND p.archived_at IS NULL WHERE a.project_id=${scope.projectId} AND a.deleted_at IS NULL
  UNION SELECT 'group',g.remote_id,NULL,g.group_id FROM worker_group_targets g WHERE g.project_id=${scope.projectId} AND g.server=${server} AND g.domain=${domain}
 ), resolved AS (
   SELECT w.kind,w.id remote,p.app,p.id FROM wanted w
   LEFT JOIN principals p ON (w.kind,w.id)=(p.kind,p.remote)
 ), incomplete AS (
   SELECT 1 FROM resolved GROUP BY kind,remote
   HAVING count(id)>1 OR (NOT ${allowUnmapped} AND count(id)=0) LIMIT 1
 )
   SELECT kind,remote,app,id FROM resolved WHERE NOT EXISTS(SELECT FROM incomplete)
   UNION ALL SELECT NULL,NULL,NULL,NULL FROM incomplete
   ORDER BY kind,remote,app,id`.execute(tx);
	const principals = new Map<string, RowAssignee>();
	for (const r of resources.rows) {
		if (!r.kind || !r.remote) return missing();
		if (!r.id && allowUnmapped) continue;
		if (!r.id) return missing();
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
	return { principals, resources: resources.rows };
}

/** A name is never a reverse lookup key. Each source principal resolves to exactly
 * one live local principal through this same space's own immutable source IDs. */
async function mappedAudience(
	tx: Transaction<AppDatabase>,
	access: InventoryAccess,
	evidence: SourceIdentityEvidence,
	purpose: "read" | "transfer",
	workbook: UploadedSourceWorkbook,
	attempt: string,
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
	const { principals, resources } = await mapReviewedWorkbookOwners(
		tx,
		workbook.access,
		workbook.uploadId,
		attempt,
		locked.origin,
	);
	const groups = [];
	for (const resource of resources) {
		if (resource.kind !== "group") continue;
		const { remote, id } = resource;
		if (!remote || !id) return missing();
		const principal = principals.get(key("group", remote));
		if (principal?.kind !== "group") return missing();
		groups.push({
			remote,
			facts: await targetGroupFacts(
				tx,
				scope.projectId,
				principal.id,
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
	const workers = await mappedLookupWorkers(
		tx,
		{ projectId: scope.projectId, server, domain },
		flat,
	);
	if (!workers) return missing();
	return {
		assignment,
		groups,
		workers,
		digest: canonicalJsonDigest([
			scope.projectId,
			tableId,
			locked.scopeDigest,
			locked.revision,
			flat,
			groups,
			workers,
		]),
	};
}

export async function mappedLookupWorkers(
	tx: Transaction<AppDatabase>,
	{
		projectId,
		server,
		domain,
	}: { projectId: string; server: string; domain: string },
	principals: { kind: string; id: string; app: string | null }[],
) {
	const active = sql`SELECT d.id,d.app_id FROM app_deployments d JOIN apps a ON (d.project_id,d.app_id)=(a.project_id,a.id) WHERE d.project_id=${projectId} AND d.server=${server} AND d.domain=${domain} AND d.state!='ended' AND a.deleted_at IS NULL`;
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
  wanted AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(principals)}::jsonb) q(kind text,id uuid,app text)),
  people AS (SELECT p.app_id app,p.uuid persona,p.data #>> '{locations,primaryUuid}' place
    FROM apps a JOIN blueprint_entities p ON p.app_id=a.id AND p.kind='persona' WHERE a.project_id=${projectId} AND a.deleted_at IS NULL),
  paths(app,persona,id,parent_id) AS (SELECT p.app,p.persona,l.id,l.parent_id FROM people p JOIN app_locations l ON l.app_id=p.app AND l.id::text=p.place AND l.archived_at IS NULL
    UNION SELECT s.app,s.persona,l.id,l.parent_id FROM paths s JOIN app_locations l ON l.app_id=s.app AND s.parent_id=l.id AND l.archived_at IS NULL),
  matches AS (SELECT w.kind,w.id,w.app source_app,p.app,p.persona FROM wanted w JOIN people p ON w.kind='worker' AND (w.app,w.id)=(p.app,p.persona)
    UNION SELECT w.kind,w.id,w.app source_app,m.app_id,m.persona_id FROM wanted w JOIN worker_group_members m ON w.kind='group' AND m.group_id=w.id AND m.project_id=${projectId}
    UNION SELECT w.kind,w.id,w.app source_app,p.app,p.persona FROM wanted w JOIN paths p ON w.kind='place' AND (w.app,w.id)=(p.app,p.id)),
  remote AS (SELECT d.app_id app,r.nova_resource_id persona,r.remote_id id,r.pushed_identity name FROM active d JOIN app_deployment_resources r ON r.deployment_id=d.id AND r.kind='worker' AND r.superseded_at IS NULL)
  SELECT p.app,p.persona,r.id remote,r.name,ARRAY(SELECT jsonb_build_array(m.kind,m.source_app,m.id)::text FROM matches m WHERE (m.app,m.persona)=(p.app,p.persona) ORDER BY m.kind,m.id) grants,o.revision::text organization
  FROM people p LEFT JOIN remote r ON (r.app,r.persona)=(p.app,p.persona::text) LEFT JOIN app_organization_state o ON o.app_id=p.app
  WHERE r.id IS NOT NULL OR EXISTS(SELECT 1 FROM matches m WHERE (m.app,m.persona)=(p.app,p.persona)) ORDER BY p.app,p.persona,r.id`.execute(
		tx,
	);
	if (workers.rows.some((w) => !w.remote || !w.name)) return undefined;
	return workers.rows;
}

const reviewProof = z.strictObject({
	subject: z.string(),
	cursor: lookupRestoreCursorSchema,
	directories: workbookOwnerDirectoryProofSchema,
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
	expectedGlobal: boolean | undefined,
	reviewReaders = true,
	purpose: "read" | "hand-back" = "read",
) {
	const read = async (tx: Transaction<AppDatabase>) => ({
		...(await lockInventoryScope(tx, access, purpose)),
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
	const requireOpeningReview = async (tx: Transaction<AppDatabase>) => {
		const current = await read(tx);
		if (
			current.scopeDigest !== initial.scopeDigest ||
			current.revision !== initial.revision ||
			current.readers !== initial.readers
		)
			return changed();
	};
	const authorizeSend = () => withAppTx(requireOpeningReview);
	const tables = await listHqLookupTables(grant.creds, origin.domain, {
		authorizePage: authorizeSend,
	});
	if ("success" in tables) return changed();
	const table = tables.find(
		({ id, tag, isGlobal }) =>
			id === origin.remoteId &&
			tag === initial.table.tag &&
			(expectedGlobal === undefined || isGlobal === expectedGlobal),
	);
	if (!table) return changed();
	const revision = await readLookupOwnershipRevision(
		grant.creds,
		origin.domain,
		table,
		{
			binding: assignedLookupRevisionBinding(table),
			work: workbookWorkerRestoreBudget,
			authorizeSend,
		},
	);
	if ("success" in revision) return changed();
	const directories = await openWorkbookOwnerDirectory(
		grant.creds,
		origin.domain,
		{ ...access.scope, tableId: access.tableId },
		requireOpeningReview,
	);
	await authorizeSend();
	const payload = Buffer.from(
		JSON.stringify({
			subject,
			cursor: revision.cursor,
			directories,
			scope: initial.scopeDigest,
			revision: initial.revision,
			readers: initial.readers,
			expires: Date.now() + 30 * 60_000,
		}),
	).toString("base64url");
	return `${payload}.${reviewMac(payload).toString("base64url")}`;
}

function assignedSourceReview(
	token: string,
	subject: string,
	recovering = false,
) {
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
	const decoded = reviewProof.safeParse(
		JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
	);
	if (
		!decoded.success ||
		decoded.data.subject !== subject ||
		(!recovering && Date.now() >= decoded.data.expires)
	)
		return changed();
	return decoded.data;
}

export function assignedSourceReviewEvidence(
	token: string,
	subject: string,
	recovering = false,
) {
	const { cursor, directories, expires } = assignedSourceReview(
		token,
		subject,
		recovering,
	);
	return { cursor, directories, expires };
}

export function scopedSourceWorkbookUpload(
	access: InventoryAccess,
	purpose: "read" | "transfer" | "hand-back",
	token: string,
	subject: string,
	recoveryUpload?: string,
): WorkbookAccess {
	const workbook: WorkbookAccess = {
		...access,
		purpose: purpose === "read" ? "source" : "takeover",
		review: token,
		async requireReview(tx) {
			const canResume = recoveryUpload !== undefined;
			const review = assignedSourceReview(token, subject, canResume);
			const locked = await lockInventoryScope(tx, access, purpose);
			return (
				locked.scopeDigest === review.scope &&
				locked.revision === review.revision &&
				(review.readers === null ||
					review.readers === (await workbookReviewReaders(tx, access))) &&
				(Date.now() < review.expires ||
					(canResume &&
						(await lookupWorkbookRecoveryIsConfirmed(
							tx,
							workbook,
							recoveryUpload,
						))))
			);
		},
	};
	return workbook;
}

type UploadedSourceWorkbook = {
	uploadId: string;
	access: WorkbookAccess;
};

/** Verify assignments for every byte-delivery path with the same selected
 * workbook and worker restores. Recheck the audience in the write transaction. */
export async function withVerifiedSourceOwners<T>(
	access: InventoryAccess,
	purpose: "read" | "transfer",
	workbook: UploadedSourceWorkbook,
	use: (
		tx: Transaction<AppDatabase>,
		latest: {
			locked: Awaited<ReturnType<typeof lockInventoryScope>>;
			receipt: SelectedWorkbookEvidence["receipt"];
			inventory: LookupSourceWitness;
			canonical: Awaited<
				ReturnType<typeof observeUploadedLookupAssignments>
			>["canonical"];
			inlineRows?: readonly InventoryRow[];
			finishWorkbook?: () => Promise<void>;
			assignmentCursor: LookupRestoreCursor;
			assignments: SourceAssignments;
		},
	) => Promise<T>,
	options: {
		review: ReturnType<typeof assignedSourceReviewEvidence>;
		expectedGlobal?: true;
		/** Locks `use` takes that come before the lookup lock prefix (an
		 * app-bound writer's app rows), taken first in the writing transaction
		 * so it follows lib/lookup/CLAUDE.md § Valid writes. */
		lockFirst?: (tx: Transaction<AppDatabase>) => Promise<void>;
	},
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
		const canonical = managedCanonicalSchema.safeParse(
			initial.table.hq_canonical,
		).data?.source;
		const recoveryDeadline =
			purpose === "transfer"
				? await beginOrResumeWorkbookRecovery(
						workbook.access,
						workbook.uploadId,
						options.review.expires,
						Object.values(options.review.directories).filter(
							(id) => id !== null,
						),
					)
				: undefined;
		const authorizeSend = async () => {
			if (!(await withAppTx(workbook.access.requireReview))) return changed();
		};
		const recover = {
			inventory: undefined as
				| Awaited<ReturnType<typeof stageWorkbookInventory>>
				| undefined,
		};
		const inlineRows =
			purpose === "transfer" && !initial.table.active_generation_id
				? ([] as InventoryRow[])
				: undefined;
		const verified = await observeUploadedLookupAssignments(
			workbook.access,
			workbook.uploadId,
			{
				credentials,
				domain: origin.domain,
				tag: initial.table.tag,
				remoteId: origin.remoteId,
				signal,
				directories: options.review.directories,
				requireDetail: inlineRows ? true : canonical?.requireRowDetails,
				...(inlineRows && {
					observeNativeRow(row, ordinal) {
						if (ordinal >= Number(initial.table.row_count)) return changed();
						inlineRows[ordinal] = inventoryRow(row);
					},
				}),
				authorizePage: authorizeSend,
				...(recoveryDeadline && {
					preferDetails: canonical?.recoveredFromWorkbook,
					async verifyRecheckAnchor(table) {
						const current = await readLookupOwnershipRevision(
							credentials,
							origin.domain,
							table,
							{
								binding: assignedLookupRevisionBinding(table),
								since: options.review.cursor,
								cancel: signal,
								work: workbookWorkerRestoreBudget,
								authorizeSend,
							},
						);
						if ("success" in current) {
							pauseThrottledWorkbookCheck(current);
							return changed();
						}
						if (current.changed) return changed();
					},
					async prepareInventoryStage(table, workbookAttempt) {
						const inventory = await stageWorkbookInventory({
							access,
							table,
							credentials,
							domain: origin.domain,
							connectionEpoch: initial.connectionEpoch,
							workbookAttempt: {
								...workbookAttempt,
								reviewExpires: recoveryDeadline,
							},
						});
						recover.inventory = inventory;
						return inventory;
					},
				}),
			},
		).finally(() => recover.inventory?.pause());
		const { receipt, table } = verified;
		if (table.isGlobal !== (options.expectedGlobal === true)) return changed();
		const evidence = {
			receipt,
			scopeDigest: initial.scopeDigest,
			revision: initial.revision,
		};

		const before = await withAppTx(
			(tx) =>
				mappedAudience(
					tx,
					access,
					evidence,
					purpose,
					workbook,
					verified.attempt,
				),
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
				{ cancel: signal, authorizeSend },
			);
			if (!remote || !groupLookupMembersMatch(group.facts, remote))
				return missing();
		}
		const readPage = (tx: Transaction<AppDatabase>, offset: number) =>
			readWorkbookOwnerObservationPage<
				SelectedWorkbookEvidence["owners"][number]["owners"]
			>(tx, workbook.access, workbook.uploadId, verified.attempt, offset);
		const binding = assignedLookupRevisionBinding(table);
		const globalFixture = table.isGlobal ? lookupDeviceWitness() : undefined;
		const initialRevision = await readLookupOwnershipRevision(
			credentials,
			origin.domain,
			table,
			{
				binding,
				cancel: signal,
				work: workbookWorkerRestoreBudget,
				authorizeSend,
				observeGlobalRow: globalFixture?.observe,
			},
		);
		if ("success" in initialRevision) {
			if (recoveryDeadline) pauseThrottledWorkbookCheck(initialRevision);
			return changed();
		}
		if (
			!workbookIndexesMatchRestore(
				table,
				receipt,
				initialRevision.indexedFieldSequence,
			)
		)
			return changed();
		if (globalFixture) {
			const actual = globalFixture.finish();
			if (
				actual.count !== receipt.rows ||
				actual.digest !== verified.workerDigest
			)
				return changed();
		} else {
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
				// The restore authenticates the bound worker ID and name. The indexed
				// directory only lists active workers and can fail on a blank email.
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
						authorizeSend,
					},
					witness.observe,
				);
				if (
					"success" in observed ||
					observed.read !== "full" ||
					observed.principal !== "commcare" ||
					observed.workerId !== worker.remote ||
					!workbookIndexesMatchRestore(
						table,
						receipt,
						observed.indexedFieldSequence ?? observed.indexedFields,
					)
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
			await verifyHqLookupDefinition(
				credentials,
				origin.domain,
				table,
				signal,
				authorizeSend,
			)
		)
			return changed();
		const finalRevision = await readLookupOwnershipRevision(
			credentials,
			origin.domain,
			table,
			{
				binding,
				since: options.review.cursor,
				authorizeSend,
				work: workbookWorkerRestoreBudget,
				cancel: signal,
			},
		);
		if ("success" in finalRevision) {
			if (recoveryDeadline) pauseThrottledWorkbookCheck(finalRevision);
			return changed();
		}
		if (finalRevision.changed) return changed();
		return withAppTx(async (tx) => {
			await options.lockFirst?.(tx);
			const after = await mappedAudience(
				tx,
				access,
				evidence,
				purpose,
				workbook,
				verified.attempt,
			);
			if (after.digest !== before.digest) return changed();
			const locked = await lockInventoryScope(tx, access, purpose);
			return use(tx, {
				locked,
				receipt,
				inventory: verified.inventory,
				canonical: verified.canonical,
				inlineRows,
				...(recoveryDeadline && {
					finishWorkbook: () =>
						finishWorkbookRecovery(
							tx,
							{ ...workbook.access, observation: verified.observer },
							workbook.uploadId,
							verified.attempt,
						),
				}),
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

export async function transferSourceWithWorkbook(
	access: InventoryAccess,
	review: ManagedTableReview,
	workbook: UploadedSourceWorkbook,
	sourceReview: ReturnType<typeof assignedSourceReviewEvidence>,
) {
	const source = review.definition.hq?.source;
	if (source?.inventory !== "complete") return changed();
	const global = source.distribution === "global";
	return withVerifiedSourceOwners(
		access,
		"transfer",
		workbook,
		async (
			tx,
			{
				locked,
				receipt,
				inventory,
				canonical,
				inlineRows,
				finishWorkbook,
				assignmentCursor,
				assignments,
			},
		) => {
			const generation = locked.table.active_generation_id
				? await transferGeneration(tx, access, source.distribution)
				: undefined;
			// The workbook can name identical-looking rows. Check the exact
			// detail witness, including ranks, against the generation before
			// recording the original native IDs for future JSON writes.
			let baseline:
				| Awaited<ReturnType<typeof beginLookupJsonSourceAdoption>>
				| undefined;
			if (generation) {
				const { evidence } = generation;
				const exact =
					evidence.count === inventory.totalCount &&
					evidence.definitionDigest === inventory.definitionDigest &&
					evidence.throughDigest === inventory.throughDigest;
				if (global && !exact) return changed();
				if (exact)
					baseline = await beginLookupJsonSourceAdoption(
						tx,
						locked.authority,
						access.tableId,
						generation.source,
					);
			}
			const inlineBinding =
				inlineRows &&
				(await readInlineLookupSourceRows(
					tx,
					locked.authority,
					access.tableId,
					inlineRows,
				));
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
					indexedDeclarations: receipt.indexedDeclarations,
					assignments,
					beforeCustody: finishWorkbook,
					...(global && { globalWorkbook: true }),
					...(generation
						? {
								generation: {
									access,
									evidence: generation.evidence,
									observe: baseline?.observe,
								},
							}
						: {}),
				},
			);
			if (inlineBinding && inlineRows) {
				baseline = await beginLookupJsonSourceAdoption(
					tx,
					locked.authority,
					access.tableId,
					{ ...locked.origin, canonical: { ...canonical } },
				);
				for (const [index, row] of inlineRows.entries())
					await baseline.observe(inlineBinding[index].id, row);
			}
			await baseline?.finish(
				retainedLookupPolicyOf(
					global,
					canonical.fields.map(({ name }) => name),
					receipt.indexedFields,
					receipt.indexedDeclarations,
					assignmentCursor,
				),
			);
		},
		{ review: sourceReview, ...(global && { expectedGlobal: true }) },
	);
}
