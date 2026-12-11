import "server-only";

import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import {
	assignedLookupRevisionBinding,
	type LookupRestoreCursor,
	readLookupOwnershipRevision,
} from "@/lib/commcare/hq/lookupRestore";
import { uploadLookupTableWorkbook } from "@/lib/commcare/hq/lookupTables";
import { withAppTx } from "@/lib/db/pg";
import { workbookWorkerRestoreBudget } from "./assignedSourceTransfer";
import {
	type HeldRead,
	type LookupJsonJournal,
	type LookupJsonPublishInput,
	type LookupJsonStop,
	readWhileHeld,
} from "./lookupJsonExecutor";
import type {
	LookupJsonDestination,
	LookupJsonDestinationKey,
} from "./lookupJsonLedger";
import { verifyRetainedLookupPublish } from "./lookupJsonRetainedVerification";
import {
	recordVerifiedLookupAssignmentEdges,
	retainedWorkbookAssignmentDigest,
} from "./lookupJsonSourceAdoption";
import { hqAnsweredWrite } from "./remoteWrites";
import type { RetainedLookupAssignmentPlan } from "./retainedLookupAssignmentPlan";
import { settleLookupJsonWriteInTransaction } from "./store";

type AssignmentWriter = Required<
	Pick<
		NonNullable<LookupJsonPublishInput["retained"]>,
		"updateAssignments" | "resumeAssignments"
	>
>;
const stopBeforeSend = { writes: 0, stop: { kind: "not-verified" } } as const;
const needsReceipt = {
	writes: 1,
	stop: { kind: "assignment-receipt" },
} as const;

function nativeAssignmentIntervalIsOpen(destination: LookupJsonDestination) {
	if (!destination.mayHaveLiveReaders) return true;
	const expiresAt = destination.rewriteWindow?.expiresAt;
	return expiresAt !== undefined && Date.parse(expiresAt) > Date.now();
}

/** Upload one append workbook and settle only an independently verified outcome. */
export function retainedLookupAssignmentWriter(input: {
	creds: CommCareCredentials;
	key: LookupJsonDestinationKey;
	desired: Pick<
		LookupJsonPublishInput,
		"definition" | "rows" | "fixtureWitness"
	>;
	authorize: Parameters<typeof verifyRetainedLookupPublish>[0]["authorize"];
	change: RetainedLookupAssignmentPlan;
	ownerDigest: string;
	since?: LookupRestoreCursor;
	cancel?: AbortSignal;
	/** How long after its last start an admitted request can no longer land. */
	holdMs: number;
	journal(): LookupJsonJournal;
}): AssignmentWriter {
	const { creds, key, desired, authorize, change, ownerDigest, cancel } = input;
	const { domain } = key;
	const resumeAssignments: AssignmentWriter["resumeAssignments"] = async (
		native,
		destination,
		verifyInventory,
	) => {
		const open = destination.open;
		const { retainedPolicy: policy, revision } = destination;
		if (
			open?.kind !== "update-assignments" ||
			!open.acknowledged ||
			open.state !== "admitted" ||
			!nativeAssignmentIntervalIsOpen(destination) ||
			open.ownerDigest !== ownerDigest ||
			open.directoryDigest !== change.directoryDigest ||
			!policy ||
			revision === null
		)
			return needsReceipt.stop;
		// Global restores show every row. Only the selected HQ workbook can
		// independently confirm the dormant owner IDs.
		if (native.isGlobal) return needsReceipt.stop;
		const operationId = open.id;
		const journal = input.journal();
		const answered = { writeIds: [], answered: true };
		const openReview = async () => {
			await journal.settle(operationId, { kind: "review" }, answered);
			return needsReceipt.stop;
		};
		const inventory = await verifyInventory();
		if (inventory) {
			if (inventory.kind === "checkpoint" || inventory.kind === "read-failed")
				return inventory;
			return openReview();
		}
		const stop = await verifyRetainedLookupPublish({
			...desired,
			creds,
			key,
			table: native,
			revision,
			policy,
			authorize,
			cancel,
			assignmentReceipt: {
				operationId,
				ownerDigest,
				owners: change.nativeAssignments,
				checkNames: change.namesUnchanged,
				async finish(tx, ownershipCursor) {
					if (!nativeAssignmentIntervalIsOpen(destination)) return false;
					const recorded = await recordVerifiedLookupAssignmentEdges(tx, key, {
						operationId,
						ownerDigest,
						rows: change.rows,
						ownershipCursor,
					});
					if (!recorded) return false;
					await settleLookupJsonWriteInTransaction(
						tx,
						key,
						operationId,
						{ kind: "applied", remoteId: native.id },
						answered,
					);
					return true;
				},
			},
		});
		if (!stop || stop.kind === "checkpoint" || stop.kind === "read-failed")
			return stop;
		return openReview();
	};
	const updateAssignments: AssignmentWriter["updateAssignments"] = async (
		native,
		destination,
		verifyInventory,
		bindings,
	) => {
		const { retainedPolicy: policy, revision } = destination;
		if (!policy || revision === null || !(await change.namesUnchanged()))
			return stopBeforeSend;
		const restore = {
			binding: assignedLookupRevisionBinding(native),
			work: workbookWorkerRestoreBudget,
			cancel,
			authorizeSend: () => withAppTx(authorize),
		};
		let since = input.since;
		if (policy.needsRestoreVerification) {
			const window = destination.rewriteWindow;
			if (
				!policy.settledOwnerEdges ||
				!bindings.rewrite ||
				window?.binding !== bindings.rewrite ||
				!nativeAssignmentIntervalIsOpen(destination)
			)
				return stopBeforeSend;
			// Renewing a coordination window cannot prove what took place
			// between windows. Rebind to the exact assignments in a reviewed
			// workbook before trusting the restored values again.
			if (window.interrupted) {
				if (!since) return stopBeforeSend;
				const fresh = await readLookupOwnershipRevision(creds, domain, native, {
					...restore,
					since,
				});
				if ("success" in fresh)
					return { writes: 0, stop: { kind: "read-failed", error: fresh } };
				if (fresh.changed) return stopBeforeSend;
			}
			const inventory = await verifyInventory();
			if (inventory) return { writes: 0, stop: inventory };
			const stop = await verifyRetainedLookupPublish({
				...desired,
				creds,
				key,
				table: native,
				revision,
				policy,
				authorize,
				cancel,
				settledBeforeAssignment(cursor) {
					since = cursor;
				},
			});
			if (stop) return { writes: 0, stop };
		}
		if (!since) return stopBeforeSend;
		const current = await readLookupOwnershipRevision(creds, domain, native, {
			...restore,
			since,
		});
		if ("success" in current)
			return { writes: 0, stop: { kind: "read-failed", error: current } };
		if (current.changed) return stopBeforeSend;

		if (!destination.ledger) return stopBeforeSend;
		const workbook = await change.compileWorkbook(
			destination.ledger,
			native.isGlobal,
		);
		if (!workbook) return stopBeforeSend;
		const { rows } = destination.ledger;
		const nativeAssignmentDigest = await withAppTx(async (tx) => {
			await authorize(tx);
			return retainedWorkbookAssignmentDigest(
				tx,
				key.projectId,
				key.tableId,
				key,
				rows,
				policy,
				change.nativeAssignments,
			);
		});
		if (!nativeAssignmentDigest) return stopBeforeSend;
		const journal = input.journal();
		const admission = await journal.admit(
			{
				kind: "update-assignments",
				remoteId: native.id,
				tag: native.tag,
				beforeDigest: policy.ownerDigest,
				ownerDigest,
				directoryDigest: change.directoryDigest,
				nativeAssignmentDigest,
			},
			revision,
			bindings.batch,
			bindings.rewrite,
		);
		if (admission.kind === "refused")
			return {
				writes: 0,
				stop: { kind: "admission", reason: admission.reason },
			};
		if (admission.kind !== "admitted")
			return {
				writes: 0,
				stop: { kind: admission.kind === "busy" ? "busy" : "checkpoint" },
			};
		const { operationId, writeIds } = admission;
		const answered = { writeIds, answered: true };
		const unsent = async (stop: LookupJsonStop) => {
			await journal.settle(operationId, { kind: "not-applied" }, answered);
			return { writes: 0, stop };
		};
		/* The ownership read can take minutes: the workbook's hold starts
		 * again as it runs and again as the workbook leaves, or nothing is
		 * sent. */
		let held: HeldRead<Awaited<ReturnType<typeof readLookupOwnershipRevision>>>;
		try {
			held = await readWhileHeld(journal, admission, input.holdMs, () =>
				readLookupOwnershipRevision(creds, domain, native, {
					...restore,
					since: current.cursor,
				}),
			);
		} catch (error) {
			await journal.settle(operationId, { kind: "not-applied" }, answered);
			throw error;
		}
		if (held.kind === "lost")
			return {
				writes: 0,
				stop: { kind: held.dispatch === "expired" ? "checkpoint" : "busy" },
			};
		const unmodified = held.value;
		if ("success" in unmodified || unmodified.changed)
			return unsent(stopBeforeSend.stop);
		if (!nativeAssignmentIntervalIsOpen(destination))
			return unsent({ kind: "rewrite-window" });
		const dispatch = await journal.dispatch(operationId, writeIds);
		if (dispatch !== "sending")
			return {
				writes: 0,
				stop: { kind: dispatch === "expired" ? "checkpoint" : "busy" },
			};

		const uploaded = await uploadLookupTableWorkbook(
			creds,
			domain,
			workbook.open(),
			{ replace: false },
		);
		if (!uploaded.success) {
			await journal.settle(
				operationId,
				{ kind: uploaded.mayHaveLanded ? "uncertain" : "not-applied" },
				{ writeIds, answered: hqAnsweredWrite(uploaded) },
			);
			return uploaded.mayHaveLanded
				? needsReceipt
				: { writes: 1, stop: { kind: "refused", error: uploaded } };
		}

		await journal.settle(
			operationId,
			{ kind: "assignment-acknowledged" },
			answered,
		);
		const acknowledged = await journal.read();
		const stop = await resumeAssignments(native, acknowledged, verifyInventory);
		return { writes: 1, stop };
	};
	return { updateAssignments, resumeAssignments };
}
