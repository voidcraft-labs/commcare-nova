import "server-only";

import type { Transaction } from "kysely";

import {
	assignedLookupRevisionBinding,
	readLookupOwnershipRevision,
} from "@/lib/commcare/hq/lookupRestore";
import type { HqLookupTable } from "@/lib/commcare/hq/lookupTables";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import { getHqCredentials } from "@/lib/db/settings";
import { LookupError } from "@/lib/lookup/errors";
import {
	type InventoryAccess,
	lockInventoryScope,
} from "@/lib/lookup/generations/scope";
import {
	beginOrResumeWorkbookRecovery,
	finishWorkbookRecovery,
	requireWorkbookOwnerObservation,
	sourceRecoveryHandles,
} from "@/lib/lookup/workbookUpload/store";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	assignedSourceReviewEvidence,
	beginSourceOwnershipReview,
	scopedSourceWorkbookUpload,
	workbookWorkerRestoreBudget,
} from "./assignedSourceTransfer";
import {
	observeUploadedLookupAssignments,
	pauseThrottledWorkbookCheck,
} from "./largeLookupWorkbookObservation";
import { historicalSourceWorkbook } from "./managedLookupObservation";
import { stageWorkbookInventory } from "./recoverWorkbookInventory";
import { withSourceBulkRead } from "./sourceReadBudget";

const unavailable = () =>
	new LookupError(
		"conflict",
		"This lookup source changed during the workbook check. You can refresh it and start a new check.",
	);

function inspectionSubject(access: InventoryAccess) {
	return canonicalJsonDigest([
		"observe-selected-lookup-workbook",
		access.scope.projectId,
		access.scope.actorId,
		access.tableId,
	]);
}

export function sourceWorkbookInspectionAccess(
	access: InventoryAccess,
	token: string,
	recoveryUpload?: string,
) {
	return scopedSourceWorkbookUpload(
		access,
		"read",
		token,
		inspectionSubject(access),
		recoveryUpload,
	);
}

export async function beginSourceLookupWorkbookCheck(access: InventoryAccess) {
	const current = await withAppTx((tx) => lockInventoryScope(tx, access));
	const global = current.table.hq_canonical?.isGlobal;
	if (typeof global !== "boolean") throw unavailable();
	return beginSourceOwnershipReview(
		access,
		current.scopeDigest,
		inspectionSubject(access),
		global,
		false,
	);
}

export function resumableSourceLookupWorkbookCheck(access: InventoryAccess) {
	return withAppTx(async (tx) => {
		let after: { deadline: string; uploadId: string } | undefined;
		for (;;) {
			const handles = await sourceRecoveryHandles(tx, access, after);
			if (!handles.length) return null;
			for (const { review, uploadId } of handles) {
				const workbook = sourceWorkbookInspectionAccess(
					access,
					review,
					uploadId,
				);
				try {
					if (await workbook.requireReview(tx)) return { review, uploadId };
				} catch (error) {
					if (!(error instanceof LookupError)) throw error;
				}
			}
			after = handles.at(-1);
		}
	});
}

export async function sourceWorkbookStatus(access: InventoryAccess) {
	const recovery = await resumableSourceLookupWorkbookCheck(access);
	// A paused recovery can be the first usable inventory. Reading a
	// historical receipt requires the native row permission probe first.
	return {
		recovery,
		receipt: recovery ? null : await historicalSourceWorkbook(access),
	};
}

export async function recordSourceLookupWorkbookCheck(
	access: InventoryAccess,
	uploadId: string,
	token: string,
	refreshInventory = false,
) {
	const { cursor, directories, expires } = assignedSourceReviewEvidence(
		token,
		inspectionSubject(access),
		refreshInventory,
	);
	const workbook = sourceWorkbookInspectionAccess(
		access,
		token,
		refreshInventory ? uploadId : undefined,
	);
	return withSourceBulkRead(async (signal) => {
		const recoveryDeadline = refreshInventory
			? await beginOrResumeWorkbookRecovery(
					workbook,
					uploadId,
					expires,
					Object.values(directories).filter((value) => value !== null),
				)
			: new Date(expires);
		const current = await withAppTx((tx) => lockInventoryScope(tx, access));
		const { origin } = current;
		const connection = await getHqCredentials(
			access.scope.actorId,
			origin.domain,
		);
		if (
			!connection.ok ||
			connection.creds.server !== origin.server ||
			connection.creds.username !== current.username
		)
			throw unavailable();
		const credentials = connection.creds;
		const state: {
			inventory?: Awaited<ReturnType<typeof stageWorkbookInventory>>;
		} = {};
		const authorizeSend = async () => {
			if (!(await withAppTx(workbook.requireReview))) throw unavailable();
			await state.inventory?.authorize();
		};
		const checkCurrent = async (table: HqLookupTable) => {
			const unchanged = await readLookupOwnershipRevision(
				credentials,
				origin.domain,
				table,
				{
					binding: assignedLookupRevisionBinding(table),
					since: cursor,
					authorizeSend,
					cancel: signal,
					work: workbookWorkerRestoreBudget,
				},
			);
			if ("success" in unchanged) {
				if (refreshInventory) pauseThrottledWorkbookCheck(unchanged);
				throw unavailable();
			}
			if (unchanged.changed) throw unavailable();
		};
		try {
			const verified = await observeUploadedLookupAssignments(
				workbook,
				uploadId,
				{
					credentials,
					tag: current.table.tag,
					domain: origin.domain,
					remoteId: origin.remoteId,
					signal,
					directories,
					authorizePage: authorizeSend,
					...(refreshInventory && {
						verifyRecheckAnchor: checkCurrent,
						async prepareInventoryStage(table, workbookAttempt) {
							const inventory = await stageWorkbookInventory({
								access,
								table,
								credentials,
								domain: origin.domain,
								connectionEpoch: current.connectionEpoch,
								workbookAttempt: {
									...workbookAttempt,
									reviewExpires: recoveryDeadline,
								},
							});
							state.inventory = inventory;
							return inventory;
						},
					}),
				},
			);
			const binding = assignedLookupRevisionBinding(verified.table);
			const indexes = await readLookupOwnershipRevision(
				credentials,
				origin.domain,
				verified.table,
				{
					binding,
					cancel: signal,
					work: workbookWorkerRestoreBudget,
					authorizeSend,
				},
			);
			if ("success" in indexes) {
				if (refreshInventory) pauseThrottledWorkbookCheck(indexes);
				throw unavailable();
			}
			if (
				canonicalJsonDigest(indexes.indexedFields) !==
				canonicalJsonDigest(verified.receipt.indexedFields)
			)
				throw unavailable();
			const record = async (tx: Transaction<AppDatabase>) => {
				if (refreshInventory)
					await finishWorkbookRecovery(
						tx,
						{ ...workbook, observation: verified.observer },
						uploadId,
						verified.attempt,
					);
				else
					await requireWorkbookOwnerObservation(
						tx,
						workbook,
						uploadId,
						verified.attempt,
					);
				await tx
					.updateTable("lookup_tables")
					.set({
						hq_source_observation: JSON.stringify({
							receipt: verified.receipt,
							attestedBy: access.scope.actorId,
							assignmentDigest: verified.observation.assignmentDigest,
						}),
					})
					.where("project_id", "=", access.scope.projectId)
					.where("id", "=", access.tableId)
					.executeTakeFirstOrThrow();
			};
			await checkCurrent(verified.table);
			if (state.inventory)
				await state.inventory.promote(
					verified.inventory,
					verified.canonical,
					record,
				);
			else await withAppTx(record);
			return verified.receipt;
		} finally {
			await state.inventory?.pause();
		}
	});
}
