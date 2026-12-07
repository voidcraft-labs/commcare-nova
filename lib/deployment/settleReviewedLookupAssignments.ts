import "server-only";

import { sql, type Transaction } from "kysely";
import type { LookupRestoreCursor } from "@/lib/commcare/hq/lookupRestore";
import { lookupOwnerKinds } from "@/lib/commcare/hq/lookupWorkbook";
import type { AppDatabase } from "@/lib/db/pg";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import { LookupError } from "@/lib/lookup/errors";
import {
	readWorkbookOwnerObservationPage,
	type WorkbookAccess,
} from "@/lib/lookup/workbookUpload/store";
import {
	advanceLookupProjectRevision,
	notifyCommittedLookupMutation,
	updateLockedLookupTable,
} from "@/lib/lookup/writerTransaction";
import { mapReviewedWorkbookOwners } from "./assignedSourceTransfer";
import {
	readLookupJsonDestination,
	settleLookupJsonOperationInTransaction,
} from "./lookupJsonLedger";
import {
	retainedLookupOwnerDigest,
	retainedWorkbookAssignmentDigest,
	verifyRetainedOwnerEdges,
} from "./lookupJsonSourceAdoption";
import type { SelectedWorkbookEvidence } from "./managedLookupObservation";
import { LOOKUP_JSON_HOLD_MS } from "./store";

const changed = () =>
	new LookupError(
		"conflict",
		"The workbook’s row identities or assignments differ from the current table. You can review the table and its worker access in Project data.",
	);

const rewritesAssignments = () =>
	new LookupError(
		"conflict",
		"Some Nova rows have different assignments. You can review those selections before keeping the published assignments.",
	);

/** Record either the dormant source assignments or already matching Nova
 * selections. Each owner stays paired with its original remote row ID.
 * In both modes, row values and ordering are independent of the review. */
export async function settleReviewedLookupAssignments(
	tx: Transaction<AppDatabase>,
	input: {
		workbook: WorkbookAccess;
		uploadId: string;
		attempt: string;
		target: { server: string; domain: string; remoteId: string; tag: string };
		tableId: LookupTableId;
		observedRows: number;
		observedAssignmentDigest?: string;
		mode: "keep-global" | "match-nova";
		global: boolean;
		cursor: LookupRestoreCursor;
		indexedFieldSequence: readonly string[];
	},
) {
	const { workbook, uploadId, attempt, target, tableId } = input;
	const { projectId, actorId } = workbook.scope;
	const key = { projectId, tableId, ...target };
	const destination = await readLookupJsonDestination(tx, key, {
		lock: true,
		includeRows: false,
	});
	const policy = destination.retainedPolicy;
	const keepGlobal = input.mode === "keep-global";
	const canRecord = keepGlobal
		? input.global &&
			(!policy ||
				(policy.global &&
					(!policy.assignmentEvidence || policy.unmappedOwnerEdges)))
		: policy?.global === input.global && policy.assignmentEvidence === true;
	const recovering =
		!keepGlobal && destination.open?.kind === "update-assignments"
			? destination.open
			: undefined;
	if (
		(destination.open &&
			(!recovering ||
				Date.now() < recovering.admittedAt.getTime() + LOOKUP_JSON_HOLD_MS)) ||
		destination.ledger?.remoteTableId !== target.remoteId ||
		destination.ledger.tag !== target.tag ||
		!canRecord ||
		JSON.stringify(policy?.indexedFieldSequence ?? []) !==
			JSON.stringify(input.indexedFieldSequence)
	)
		throw changed();
	const table = {
		project_id: projectId,
		table_id: tableId,
		server: target.server,
		domain: target.domain,
	};
	const count = await tx
		.selectFrom("lookup_json_destination_rows")
		.select(({ fn }) => fn.countAll().as("size"))
		.where((eb) => eb.and(table))
		.executeTakeFirstOrThrow();
	if (Number(count.size) !== input.observedRows) throw changed();

	const advanceReview = async () => {
		const revision = await advanceLookupProjectRevision(tx, projectId);
		const held = await updateLockedLookupTable(tx, projectId, tableId, {
			rows_revision: revision,
			updated_at: new Date(),
			updated_by: actorId,
		});
		await notifyCommittedLookupMutation(tx, projectId, revision);
		return String(held.rows_revision);
	};
	if (!keepGlobal && policy && input.observedAssignmentDigest) {
		const held = await readLookupJsonDestination(tx, key);
		const prior =
			held.ledger &&
			(await retainedWorkbookAssignmentDigest(
				tx,
				projectId,
				tableId,
				target,
				held.ledger.rows,
				policy,
			));
		if (prior === input.observedAssignmentDigest) {
			// HQ still delivers the exact prior assignments. Keep the
			// builder’s newer selections and allow a new attempt.
			const { needsRestoreVerification: _, ...settled } = policy;
			await tx
				.updateTable("lookup_json_destinations")
				.set({
					retained_policy: JSON.stringify({
						...settled,
						ownershipCursor: input.cursor,
					}),
					revision: sql`revision + 1`,
					verified_publish_binding: null,
					write_batch_binding: null,
					...(recovering && { rewrite_window: null }),
					inventory_comparison: null,
				})
				.where((eb) => eb.and(table))
				.executeTakeFirstOrThrow();
			if (recovering)
				await settleLookupJsonOperationInTransaction(tx, key, recovering.id, {
					kind: "not-applied",
				});
			return advanceReview();
		}
	}
	const matchesSent =
		recovering !== undefined &&
		input.observedAssignmentDigest === recovering.nativeAssignmentDigest;
	const { principals } = await mapReviewedWorkbookOwners(
		tx,
		workbook,
		uploadId,
		attempt,
		target,
		keepGlobal || matchesSent,
	);
	let offset = 0;
	let unmapped = false;
	while (offset < input.observedRows) {
		const page = await readWorkbookOwnerObservationPage<
			SelectedWorkbookEvidence["owners"][number]["owners"]
		>(tx, workbook, uploadId, attempt, offset);
		if (!page.length) throw changed();
		const edges = page.map(({ rowId, ordinal, owners }) => {
			if (ordinal !== offset++) throw changed();
			const entries = lookupOwnerKinds.flatMap((kind) =>
				owners[kind].map(({ id: remoteId }) => {
					const owner = principals.get(JSON.stringify([kind, remoteId]));
					if (!owner)
						return [
							kind === "user" ? "worker" : kind === "location" ? "place" : kind,
							"",
							null,
							remoteId,
						] as const;
					return [
						owner.kind,
						owner.kind === "group" ? "" : owner.appId,
						owner.id,
						remoteId,
					] as const;
				}),
			);
			const distinct = new Map(
				entries.map((entry) => [JSON.stringify(entry), entry]),
			);
			return { id: rowId, edges: [...distinct.values()] };
		});
		unmapped ||= edges.some(({ edges }) =>
			edges.some((edge) => edge[2] === null),
		);
		const updated = await sql`
			UPDATE lookup_json_destination_rows ledger SET retained_owner_edges=incoming.edges
			FROM jsonb_to_recordset(${JSON.stringify(edges)}::jsonb) incoming(id text, edges jsonb)
			WHERE ledger.project_id=${projectId} AND ledger.table_id=${tableId}
				AND ledger.server=${target.server} AND ledger.domain=${target.domain}
				AND ledger.remote_row_id=incoming.id`.execute(tx);
		if (
			updated.numAffectedRows !== BigInt(page.length) ||
			offset > input.observedRows
		)
			throw changed();
	}
	if (keepGlobal) {
		const wouldAddToReviewedAudience = await sql`
			SELECT 1
			FROM lookup_json_destination_rows ledger
			JOIN lookup_rows local ON
				(local.project_id,local.table_id,local.id)=(ledger.project_id,ledger.table_id,ledger.row_id)
			JOIN lookup_tables source ON
				(source.project_id,source.id)=(ledger.project_id,ledger.table_id)
			CROSS JOIN LATERAL jsonb_array_elements(ledger.retained_owner_edges) AS edge
			WHERE ledger.project_id=${projectId} AND ledger.table_id=${tableId}
				AND ledger.server=${target.server} AND ledger.domain=${target.domain}
				AND edge->>2 IS NOT NULL
				AND (source.worker_access='assigned' OR EXISTS (
					SELECT 1 FROM lookup_row_assignments a
					WHERE (a.project_id,a.table_id,a.row_id)=(ledger.project_id,ledger.table_id,ledger.row_id)
				))
				AND NOT EXISTS (
					SELECT 1 FROM lookup_row_assignments a
					WHERE (a.project_id,a.table_id,a.row_id)=(ledger.project_id,ledger.table_id,ledger.row_id)
						AND a.kind=edge->>0 AND a.principal_id=(edge->>2)::uuid
						AND coalesce(a.app_id,'')=edge->>1
				)
			LIMIT 1`.execute(tx);
		if (wouldAddToReviewedAudience.rows.length) throw rewritesAssignments();
		await sql`
			INSERT INTO lookup_row_assignments(project_id,table_id,row_id,kind,principal_id,app_id)
			SELECT ledger.project_id,ledger.table_id,ledger.row_id,
				edge->>0,(edge->>2)::uuid,nullif(edge->>1,'')
			FROM lookup_json_destination_rows ledger
			JOIN lookup_rows local ON (local.project_id,local.table_id,local.id)=(ledger.project_id,ledger.table_id,ledger.row_id)
			CROSS JOIN LATERAL jsonb_array_elements(ledger.retained_owner_edges) AS edge
			WHERE ledger.project_id=${projectId} AND ledger.table_id=${tableId}
				AND ledger.server=${target.server} AND ledger.domain=${target.domain}
				AND edge->>2 IS NOT NULL
			ON CONFLICT DO NOTHING`.execute(tx);
	}
	const owners = {
		global: input.global,
		indexedDeclarations: policy?.indexedDeclarations ?? [],
		indexedFieldSequence: input.indexedFieldSequence,
		ownerDigest: matchesSent
			? recovering.ownerDigest
			: await retainedLookupOwnerDigest(tx, projectId, tableId, target),
		ownershipCursor: input.cursor,
		assignmentEvidence: true,
		settledOwnerEdges: true,
		...(unmapped && { unmappedOwnerEdges: true as const }),
	} as const;
	if (
		!matchesSent &&
		!(await verifyRetainedOwnerEdges(
			tx,
			projectId,
			tableId,
			target,
			owners,
			owners.ownerDigest,
			keepGlobal,
		))
	)
		throw keepGlobal
			? rewritesAssignments()
			: new LookupError(
					"conflict",
					"The workbook’s assignments differ from the current Nova selections. You can check the assignments in HQ and Nova before trying again.",
				);
	if (recovering && !matchesSent) throw changed();
	const change = await tx
		.updateTable("lookup_json_destinations")
		.set({
			retained_policy: JSON.stringify(owners),
			revision: sql`revision + 1`,
			verified_publish_binding: null,
			write_batch_binding: null,
			// The reviewed receipt settles the outstanding operation. Later
			// writes need coordination for the newly confirmed revision.
			...(recovering && { rewrite_window: null }),
			inventory_comparison: null,
		})
		.where((eb) => eb.and(table))
		.executeTakeFirst();
	if (Number(change.numUpdatedRows) !== 1) throw changed();
	if (recovering)
		await settleLookupJsonOperationInTransaction(tx, key, recovering.id, {
			kind: "applied",
			remoteId: target.remoteId,
		});
	return advanceReview();
}
