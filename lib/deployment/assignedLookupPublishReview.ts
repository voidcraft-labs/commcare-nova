import "server-only";

import { randomUUID } from "node:crypto";
import type { Kysely, Transaction } from "kysely";
import { z } from "zod";
import { roleAllowsApp } from "@/lib/auth/projectRoles";
import { checkHqLookupJsonWrite } from "@/lib/commcare/hq/lookupJson";
import { workbookOwnerDirectoryProofSchema } from "@/lib/commcare/hq/lookupOwners";
import {
	assignedLookupRevisionBinding,
	lookupRestoreCursorSchema,
	readLookupOwnershipRevision,
} from "@/lib/commcare/hq/lookupRestore";
import { listHqLookupTables } from "@/lib/commcare/hq/lookupTables";
import { workbookIndexesMatchRestore } from "@/lib/commcare/hq/lookupWorkbook";
import { processMemoryMeter, runInLease } from "@/lib/commcare/hq/memoryMeter";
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
import { LookupError } from "@/lib/lookup/errors";
import { lockLookupTablesForPublishInTransaction } from "@/lib/lookup/managed";
import type { LookupScope } from "@/lib/lookup/types";
import {
	stageInlineLookupWorkbook,
	type WorkbookAccess,
} from "@/lib/lookup/workbookUpload/store";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { workbookWorkerRestoreBudget } from "./assignedSourceTransfer";
import {
	observeUploadedLookupAssignments,
	pauseThrottledWorkbookCheck,
} from "./largeLookupWorkbookObservation";
import { readLookupJsonDestination } from "./lookupJsonLedger";
import { verifyRetainedOwnerEdges } from "./lookupJsonSourceAdoption";
import { openWorkbookOwnerDirectory } from "./lookupWorkbookOwnerDirectory";
import { stageWorkbookInventory } from "./recoverWorkbookInventory";
import { sessionManagementGrant } from "./sessionManagementGrant";
import { settleReviewedLookupAssignments } from "./settleReviewedLookupAssignments";

export const assignmentReviewTargetSchema = z.strictObject({
	server: z.enum(COMMCARE_SERVER_IDS),
	domain: z.string().min(1).max(255),
	remoteId: z.string().regex(/^[a-f0-9]{32}$/),
	tag: z.string().min(1).max(32),
});
type Target = z.infer<typeof assignmentReviewTargetSchema>;

const evidenceSchema = z.strictObject({
	target: assignmentReviewTargetSchema,
	connection: z.string(),
	sessionDigest: z.string(),
	definitionRevision: z.string(),
	rowsRevision: z.string(),
	cursor: lookupRestoreCursorSchema,
	global: z.literal(true).optional(),
	retainGlobal: z.literal(true).optional(),
	matchNova: z.literal(true).optional(),
	indexedFieldSequence: z.array(z.string()),
	directories: workbookOwnerDirectoryProofSchema,
	observation: z
		.strictObject({
			digest: z.string(),
			assignmentDigest: z.string(),
			rows: z.number().int().nonnegative(),
			assignedRows: z.number().int().nonnegative(),
			indexedFields: z.array(z.string()),
			retentionUpload: z
				.strictObject({ uploadId: z.uuid(), attempt: z.uuid() })
				.optional(),
		})
		.optional(),
	confirmed: z.boolean(),
});
type Evidence = z.infer<typeof evidenceSchema>;
const reviewDuration = 30 * 60_000;
const unavailable = {
	ok: false,
	message:
		"Nova couldn’t verify the current assignments. You can start a new review and download just this table from CommCare HQ.",
} as const;

function workbookReviewMoved(): never {
	throw new LookupError("invalid_input", unavailable.message);
}

export async function assignedWorkbookReviewTargets(
	scope: LookupScope,
	tableId: LookupTableId,
): Promise<Target[]> {
	if (!roleAllowsApp(scope.role, "edit")) return [];
	const db = await getAppDb();
	const [local, rows] = await Promise.all([
		db
			.selectFrom("lookup_tables")
			.select([
				"tag",
				"hq_server",
				"hq_domain",
				"hq_remote_id",
				"hq_taken_over_at",
				"hq_canonical",
				"worker_access",
			])
			.where("project_id", "=", scope.projectId)
			.where("id", "=", tableId)
			.executeTakeFirst(),
		db
			.selectFrom("app_deployment_resources as r")
			.innerJoin("app_deployments as d", "d.id", "r.deployment_id")
			.leftJoin("project_space_resource_baselines as b", (join) =>
				join
					.onRef("b.project_id", "=", "d.project_id")
					.onRef("b.server", "=", "d.server")
					.onRef("b.domain", "=", "d.domain")
					.onRef("b.remote_id", "=", "r.remote_id")
					.on("b.kind", "=", "lookup-table"),
			)
			.select([
				"d.server",
				"d.domain",
				"r.remote_id",
				"r.pushed_identity",
				"b.canonical",
			])
			.where("d.project_id", "=", scope.projectId)
			.where("d.state", "!=", "ended")
			.where("r.kind", "=", "lookup-table")
			.where("r.superseded_at", "is", null)
			.where("r.nova_resource_id", "=", tableId)
			.execute(),
	]);
	if (!local) return [];
	const candidates = rows
		.filter(
			(row) =>
				row.canonical?.isGlobal === false ||
				(row.canonical == null && local.worker_access === "assigned"),
		)
		.map((row) => ({
			server: row.server,
			domain: row.domain,
			remoteId: row.remote_id,
			tag: row.pushed_identity,
		}));
	const origin = assignmentReviewTargetSchema.safeParse({
		server: local.hq_server,
		domain: local.hq_domain,
		remoteId: local.hq_remote_id,
		tag: local.tag,
	});
	if (
		local.hq_taken_over_at &&
		origin.success &&
		(local.hq_canonical?.isGlobal === false ||
			local.worker_access === "assigned" ||
			(await retainedGlobalCanBeReviewed(scope, tableId, origin.data)))
	)
		candidates.push(origin.data);
	const unique = new Map<string, Target>();
	for (const raw of candidates) {
		const parsed = assignmentReviewTargetSchema.safeParse(raw);
		if (parsed.success)
			unique.set(canonicalJsonDigest(parsed.data), parsed.data);
	}
	return [...unique.values()];
}

function receiptQuery(
	db: Kysely<AppDatabase>,
	scope: LookupScope,
	tableId: LookupTableId,
	target: Pick<Target, "server" | "domain">,
) {
	return db
		.selectFrom("assigned_lookup_publish_reviews")
		.select(["review_id", "expires_at", "evidence"])
		.where("project_id", "=", scope.projectId)
		.where("table_id", "=", tableId)
		.where("server", "=", target.server)
		.where("domain", "=", target.domain)
		.where("actor_id", "=", scope.actorId);
}

async function requireCurrentTarget(
	tx: Transaction<AppDatabase>,
	scope: LookupScope,
	tableId: LookupTableId,
	target: Target,
	sessionId: string,
	connection: string,
) {
	/* The lookup lock order (lib/lookup/CLAUDE.md § Valid writes): the
	 * membership gate and member row, then the session's rows, then Project
	 * state and the table. */
	const [table] = await lockLookupTablesForPublishInTransaction(
		tx,
		scope,
		[tableId],
		sessionManagementGrant(scope.actorId, sessionId),
	);
	if (
		!table ||
		(table.hqServer === target.server &&
			table.hqDomain === target.domain &&
			!table.takenOver)
	)
		return null;
	const key = await lockedConnection(tx, scope.actorId);
	if (
		!key?.commcare_username ||
		key.commcare_server !== target.server ||
		!key.approved_domains.some(({ name }) => name === target.domain) ||
		hqConnectionDigest(
			key.commcare_username,
			key.connection_epoch,
			target.server,
			target.domain,
		) !== connection
	)
		return null;
	const mapped = await tx
		.selectFrom("app_deployment_resources as r")
		.innerJoin("app_deployments as d", "d.id", "r.deployment_id")
		.select("r.id")
		.where("d.project_id", "=", scope.projectId)
		.where("d.server", "=", target.server)
		.where("d.domain", "=", target.domain)
		.where("d.state", "!=", "ended")
		.where("r.kind", "=", "lookup-table")
		.where("r.superseded_at", "is", null)
		.where("r.nova_resource_id", "=", tableId)
		.where("r.remote_id", "=", target.remoteId)
		.where("r.pushed_identity", "=", target.tag)
		.executeTakeFirst();
	if (mapped) return table;
	const origin = await tx
		.selectFrom("lookup_tables")
		.select("hq_remote_id")
		.where("project_id", "=", scope.projectId)
		.where("id", "=", tableId)
		.executeTakeFirst();
	return table.takenOver &&
		table.hqServer === target.server &&
		table.hqDomain === target.domain &&
		origin?.hq_remote_id === target.remoteId &&
		table.tag === target.tag
		? table
		: null;
}

async function retainedGlobalCanBeReviewed(
	scope: LookupScope,
	tableId: LookupTableId,
	target: Target,
) {
	const destination = await readLookupJsonDestination(
		await getAppDb(),
		{
			projectId: scope.projectId,
			tableId,
			server: target.server,
			domain: target.domain,
		},
		{ includeRows: false },
	);
	if (
		destination.ledger?.remoteTableId !== target.remoteId ||
		destination.ledger.tag !== target.tag ||
		destination.retainedPolicy?.global === false
	)
		return undefined;
	return {
		retainGlobal:
			destination.open?.kind !== "update-assignments" &&
			(destination.retainedPolicy?.assignmentEvidence !== true ||
				destination.retainedPolicy.unmappedOwnerEdges === true),
	};
}

/** Begin before downloading the selected workbook. Only this principal can
 * verify a continuous native observation through its own restore. */
export async function beginAssignedWorkbookReview(
	scope: LookupScope,
	tableId: LookupTableId,
	target: Target,
	sessionId: string,
) {
	if (!roleAllowsApp(scope.role, "edit")) return unavailable;
	const grant = await getHqCredentials(scope.actorId, target.domain);
	if (
		!grant.ok ||
		grant.creds.server !== target.server ||
		(await checkHqLookupJsonWrite(grant.creds, target.domain)) !== "confirmed"
	)
		return unavailable;
	const authorize = (tx: Transaction<AppDatabase>) =>
		requireCurrentTarget(
			tx,
			scope,
			tableId,
			target,
			sessionId,
			grant.connectionDigest,
		);
	const initial = await withAppTx(authorize);
	if (!initial) return unavailable;
	const requireOpeningReview = async (tx: Transaction<AppDatabase>) => {
		const current = await authorize(tx);
		if (
			current?.definitionRevision !== initial.definitionRevision ||
			current.rowsRevision !== initial.rowsRevision
		)
			workbookReviewMoved();
	};
	const authorizeSend = () => withAppTx(requireOpeningReview);
	const found = await listHqLookupTables(grant.creds, target.domain, {
		authorizePage: authorizeSend,
	});
	if ("success" in found) return unavailable;
	const table = found.find(
		({ id, tag }) => id === target.remoteId && tag === target.tag,
	);
	if (!table) return unavailable;
	const global = table.isGlobal
		? await retainedGlobalCanBeReviewed(scope, tableId, target)
		: undefined;
	if (table.isGlobal && !global) return unavailable;
	const revision = await readLookupOwnershipRevision(
		grant.creds,
		target.domain,
		table,
		{
			binding: assignedLookupRevisionBinding(table),
			authorizeSend,
			work: workbookWorkerRestoreBudget,
		},
	);
	if ("success" in revision) return unavailable;
	const directories = await openWorkbookOwnerDirectory(
		grant.creds,
		target.domain,
		{ ...scope, tableId },
		requireOpeningReview,
	);
	return withAppTx(async (tx) => {
		const current = await authorize(tx);
		if (
			current?.definitionRevision !== initial.definitionRevision ||
			current.rowsRevision !== initial.rowsRevision
		)
			return unavailable;
		const destination = await readLookupJsonDestination(
			tx,
			{ projectId: scope.projectId, tableId, ...target },
			{ includeRows: false },
		);
		const policy = destination.retainedPolicy;
		const matchNova =
			!global?.retainGlobal &&
			destination.ledger?.remoteTableId === target.remoteId &&
			destination.ledger.tag === target.tag &&
			policy?.assignmentEvidence === true &&
			policy.global === table.isGlobal &&
			(destination.open?.kind === "update-assignments" ||
				!(await verifyRetainedOwnerEdges(
					tx,
					scope.projectId,
					tableId,
					target,
					policy,
				)));
		const reviewId = randomUUID();
		const evidence: Evidence = {
			target,
			connection: grant.connectionDigest,
			sessionDigest: assignmentReviewSessionDigest(sessionId),
			definitionRevision: current.definitionRevision,
			rowsRevision: current.rowsRevision,
			cursor: revision.cursor,
			...(table.isGlobal && { global: true as const }),
			...(global?.retainGlobal && { retainGlobal: true as const }),
			...(matchNova && { matchNova: true as const }),
			indexedFieldSequence: [...revision.indexedFieldSequence],
			directories,
			confirmed: false,
		};
		const expiresAt = new Date(Date.now() + reviewDuration);
		await tx
			.insertInto("assigned_lookup_publish_reviews")
			.values({
				project_id: scope.projectId,
				table_id: tableId,
				server: target.server,
				domain: target.domain,
				actor_id: scope.actorId,
				review_id: reviewId,
				expires_at: expiresAt,
				evidence: JSON.stringify(evidence),
			})
			.onConflict((conflict) =>
				conflict
					.columns(["project_id", "table_id", "server", "domain", "actor_id"])
					.doUpdateSet({
						review_id: reviewId,
						expires_at: expiresAt,
						evidence: JSON.stringify(evidence),
					}),
			)
			.execute();
		return {
			ok: true,
			reviewId,
			...(global?.retainGlobal && { retainGlobal: true as const }),
			...(matchNova && { matchNova: true as const }),
		} as const;
	});
}

type WorkbookReviewSelection = {
	reviewId: string;
	server: CommCareServer;
	domain: string;
};

function assignmentReviewSessionDigest(sessionId: string): string {
	return canonicalJsonDigest(["assigned-lookup-workbook-review", sessionId]);
}

export function assignedWorkbookUploadAccess(
	scope: LookupScope,
	tableId: LookupTableId,
	sessionId: string,
	reviewId: string,
): WorkbookAccess {
	return {
		scope,
		tableId,
		grant: { kind: "session", sessionId },
		purpose: "publish",
		review: reviewId,
		async requireReview(tx) {
			const find = () =>
				tx
					.selectFrom("assigned_lookup_publish_reviews")
					.select(["evidence", "expires_at"])
					.where("project_id", "=", scope.projectId)
					.where("table_id", "=", tableId)
					.where("actor_id", "=", scope.actorId)
					.where("review_id", "=", reviewId);
			const held = await find().executeTakeFirst();
			const parsed = evidenceSchema.safeParse(held?.evidence);
			if (
				!held ||
				!parsed.success ||
				held.expires_at.getTime() <= Date.now() ||
				parsed.data.sessionDigest !== assignmentReviewSessionDigest(sessionId)
			)
				return false;
			const evidence = parsed.data;
			const table = await requireCurrentTarget(
				tx,
				scope,
				tableId,
				evidence.target,
				sessionId,
				evidence.connection,
			);
			return (
				table?.definitionRevision === evidence.definitionRevision &&
				table.rowsRevision === evidence.rowsRevision &&
				(await find().forShare().executeTakeFirst()) !== undefined
			);
		},
	};
}

export async function inspectAssignedWorkbookReview(
	scope: LookupScope,
	tableId: LookupTableId,
	selection: WorkbookReviewSelection,
	sessionId: string,
	workbook: Buffer | { uploadId: string },
) {
	if (!roleAllowsApp(scope.role, "edit")) return unavailable;
	const db = await getAppDb();
	const held = await receiptQuery(
		db,
		scope,
		tableId,
		selection,
	).executeTakeFirst();
	const entry = evidenceSchema.safeParse(held?.evidence);
	if (
		!entry.success ||
		held?.review_id !== selection.reviewId ||
		held.expires_at.getTime() <= Date.now() ||
		entry.data.sessionDigest !== assignmentReviewSessionDigest(sessionId)
	)
		return unavailable;
	const evidence = entry.data;
	const target = evidence.target;
	const grant = await getHqCredentials(scope.actorId, target.domain);
	if (
		!grant.ok ||
		grant.creds.server !== target.server ||
		grant.connectionDigest !== evidence.connection ||
		(await checkHqLookupJsonWrite(grant.creds, target.domain)) !== "confirmed"
	)
		return unavailable;
	const authorize = (tx: Transaction<AppDatabase>) =>
		requireCurrentTarget(
			tx,
			scope,
			tableId,
			target,
			sessionId,
			grant.connectionDigest,
		);
	const initial = await withAppTx(authorize);
	if (
		initial?.definitionRevision !== evidence.definitionRevision ||
		initial.rowsRevision !== evidence.rowsRevision
	)
		return unavailable;
	const lease = processMemoryMeter().open();
	try {
		return await runInLease(lease, async () => {
			const access = assignedWorkbookUploadAccess(
				scope,
				tableId,
				sessionId,
				selection.reviewId,
			);
			const authorizeSend = async () => {
				if (!(await withAppTx(access.requireReview))) workbookReviewMoved();
			};
			const hq = {
				credentials: grant.creds,
				domain: target.domain,
				tag: target.tag,
				remoteId: target.remoteId,
				signal: lease.signal,
			};
			const accept = async (
				table: Awaited<
					ReturnType<typeof observeUploadedLookupAssignments>
				>["table"],
				observation: NonNullable<Evidence["observation"]>,
			) => {
				if (table.isGlobal !== (evidence.global === true)) return unavailable;
				const revision = await readLookupOwnershipRevision(
					grant.creds,
					target.domain,
					table,
					{
						binding: assignedLookupRevisionBinding(table),
						since: evidence.cursor,
						cancel: lease.signal,
						authorizeSend,
						work: workbookWorkerRestoreBudget,
					},
				);
				if ("success" in revision) {
					pauseThrottledWorkbookCheck(revision);
					return unavailable;
				}
				if (revision.changed) return unavailable;
				const saved = await updateAssignedReview(
					scope,
					tableId,
					selection,
					evidence,
					{
						...evidence,
						cursor: revision.cursor,
						observation,
						confirmed: false,
					},
					authorize,
				);
				if (!saved) return unavailable;
				const { retentionUpload: _retentionUpload, ...receipt } = observation;
				return {
					ok: true,
					...receipt,
					...(evidence.retainGlobal && { retainGlobal: true as const }),
					...(evidence.matchNova && { matchNova: true as const }),
				} as const;
			};
			const uploadId = Buffer.isBuffer(workbook)
				? await stageInlineLookupWorkbook(access, workbook)
				: workbook.uploadId;
			const staged: {
				inventory?: Awaited<ReturnType<typeof stageWorkbookInventory>>;
			} = {};
			const verified = await observeUploadedLookupAssignments(
				access,
				uploadId,
				{
					...hq,
					directories: evidence.directories,
					authorizePage: authorizeSend,
					async verifyRecheckAnchor(table) {
						const current = await readLookupOwnershipRevision(
							grant.creds,
							target.domain,
							table,
							{
								binding: assignedLookupRevisionBinding(table),
								since: evidence.cursor,
								cancel: lease.signal,
								authorizeSend,
								work: workbookWorkerRestoreBudget,
							},
						);
						if ("success" in current) {
							pauseThrottledWorkbookCheck(current);
							return workbookReviewMoved();
						}
						if (current.changed) return workbookReviewMoved();
					},
					async prepareInventoryStage(table, workbookAttempt) {
						const inventory = await stageWorkbookInventory({
							access: {
								scope,
								tableId,
								grant: { kind: "session", sessionId },
								reviewedDestination: {
									...target,
									connectionDigest: grant.connectionDigest,
									reviewId: selection.reviewId,
									requireReview: access.requireReview,
								},
							},
							table,
							credentials: grant.creds,
							domain: target.domain,
							connectionEpoch: grant.connectionDigest,
							workbookAttempt: {
								...workbookAttempt,
								reviewExpires: held.expires_at,
							},
						});
						staged.inventory = inventory;
						return inventory;
					},
				},
			).finally(() => staged.inventory?.pause());
			if (
				!workbookIndexesMatchRestore(
					verified.table,
					verified.receipt,
					evidence.indexedFieldSequence,
				)
			)
				return unavailable;
			return accept(verified.table, {
				...verified.observation,
				...((evidence.retainGlobal || evidence.matchNova) && {
					retentionUpload: { uploadId, attempt: verified.attempt },
				}),
			});
		});
	} finally {
		lease.end();
	}
}

async function updateAssignedReview(
	scope: LookupScope,
	tableId: LookupTableId,
	selection: WorkbookReviewSelection,
	prior: Evidence,
	next: Evidence,
	authorize: (
		tx: Transaction<AppDatabase>,
	) => Promise<{ definitionRevision: string; rowsRevision: string } | null>,
	retain?: (tx: Transaction<AppDatabase>) => Promise<string>,
): Promise<boolean> {
	return withAppTx(async (tx) => {
		const local = await authorize(tx);
		if (
			local?.definitionRevision !== prior.definitionRevision ||
			local.rowsRevision !== prior.rowsRevision
		)
			return false;
		const row = await receiptQuery(tx, scope, tableId, selection)
			.forUpdate()
			.executeTakeFirst();
		const current = evidenceSchema.safeParse(row?.evidence);
		if (
			!current.success ||
			row?.review_id !== selection.reviewId ||
			row.expires_at.getTime() <= Date.now() ||
			canonicalJsonDigest(current.data) !== canonicalJsonDigest(prior)
		)
			return false;
		if (retain)
			next = {
				...next,
				retainGlobal: undefined,
				matchNova: undefined,
				rowsRevision: await retain(tx),
			};
		const update = await tx
			.updateTable("assigned_lookup_publish_reviews")
			.set({ evidence: JSON.stringify(next) })
			.where("project_id", "=", scope.projectId)
			.where("table_id", "=", tableId)
			.where("server", "=", selection.server)
			.where("domain", "=", selection.domain)
			.where("actor_id", "=", scope.actorId)
			.where("review_id", "=", selection.reviewId)
			.executeTakeFirst();
		return Number(update.numUpdatedRows) === 1;
	});
}

export async function confirmAssignedWorkbookReview(
	scope: LookupScope,
	tableId: LookupTableId,
	selection: WorkbookReviewSelection,
	sessionId: string,
	workbookDigest: string,
) {
	if (!roleAllowsApp(scope.role, "edit")) return unavailable;
	const db = await getAppDb();
	const held = await receiptQuery(
		db,
		scope,
		tableId,
		selection,
	).executeTakeFirst();
	const entry = evidenceSchema.safeParse(held?.evidence);
	if (
		!entry.success ||
		held?.review_id !== selection.reviewId ||
		held.expires_at.getTime() <= Date.now() ||
		entry.data.sessionDigest !== assignmentReviewSessionDigest(sessionId) ||
		entry.data.observation?.digest !== workbookDigest
	)
		return unavailable;
	const evidence = entry.data;
	const target = evidence.target;
	const grant = await getHqCredentials(scope.actorId, target.domain);
	if (
		!grant.ok ||
		grant.creds.server !== target.server ||
		grant.connectionDigest !== evidence.connection ||
		(await checkHqLookupJsonWrite(grant.creds, target.domain)) !== "confirmed"
	)
		return unavailable;
	const authorize = (tx: Transaction<AppDatabase>) =>
		requireCurrentTarget(
			tx,
			scope,
			tableId,
			target,
			sessionId,
			grant.connectionDigest,
		);
	const access = assignedWorkbookUploadAccess(
		scope,
		tableId,
		sessionId,
		selection.reviewId,
	);
	const authorizeSend = async () => {
		if (!(await withAppTx(access.requireReview))) workbookReviewMoved();
	};
	if (!(await withAppTx(access.requireReview))) return unavailable;
	const found = await listHqLookupTables(grant.creds, target.domain, {
		authorizePage: authorizeSend,
	});
	if ("success" in found) return unavailable;
	const table = found.find(
		({ id, tag, isGlobal }) =>
			id === target.remoteId &&
			tag === target.tag &&
			isGlobal === (evidence.global === true),
	);
	if (!table) return unavailable;
	const revision = await readLookupOwnershipRevision(
		grant.creds,
		target.domain,
		table,
		{
			binding: assignedLookupRevisionBinding(table),
			since: evidence.cursor,
			authorizeSend,
			work: workbookWorkerRestoreBudget,
		},
	);
	if ("success" in revision || revision.changed) return unavailable;
	const recordsAssignments = evidence.retainGlobal || evidence.matchNova;
	const upload = recordsAssignments
		? evidence.observation?.retentionUpload
		: undefined;
	if (recordsAssignments && !upload) return unavailable;
	const saved = await updateAssignedReview(
		scope,
		tableId,
		selection,
		evidence,
		{ ...evidence, cursor: revision.cursor, confirmed: true },
		authorize,
		upload &&
			((tx) =>
				settleReviewedLookupAssignments(tx, {
					workbook: access,
					...upload,
					target,
					tableId,
					observedRows: evidence.observation?.rows ?? 0,
					observedAssignmentDigest: evidence.observation?.assignmentDigest,
					mode: evidence.retainGlobal ? "keep-global" : "match-nova",
					global: evidence.global === true,
					cursor: revision.cursor,
					indexedFieldSequence: evidence.indexedFieldSequence,
				})),
	);
	return saved ? ({ ok: true } as const) : unavailable;
}

/** A reviewed workbook can establish this publisher's own baseline. Keep
 * the cursor private; every use must still obtain a fresh unchanged delta. */
export async function reviewedAssignedLookupCursor(
	scope: LookupScope,
	tableId: LookupTableId,
	target: Target,
	connection: string,
	revisions: {
		readonly definitionRevision: string;
		readonly rowsRevision: string;
	},
	assignmentDigest?: string,
) {
	const row = await receiptQuery(
		await getAppDb(),
		scope,
		tableId,
		target,
	).executeTakeFirst();
	const evidence = evidenceSchema.safeParse(row?.evidence);
	if (!evidence.success || !row || row.expires_at.getTime() <= Date.now())
		return;
	const held = evidence.data;
	if (
		!held.confirmed ||
		!held.observation ||
		(assignmentDigest !== undefined &&
			held.observation.assignmentDigest !== assignmentDigest) ||
		held.connection !== connection ||
		held.target.remoteId !== target.remoteId ||
		held.target.tag !== target.tag ||
		held.definitionRevision !== revisions.definitionRevision ||
		held.rowsRevision !== revisions.rowsRevision
	)
		return;
	return held.cursor;
}
