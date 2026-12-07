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
import type {
	LookupJsonJournal,
	LookupJsonPublishInput,
	LookupJsonStop,
} from "./lookupJsonExecutor";
import type { LookupJsonDestinationKey } from "./lookupJsonLedger";
import { verifyRetainedLookupPublish } from "./lookupJsonRetainedVerification";
import { recordVerifiedLookupAssignmentEdges } from "./lookupJsonSourceAdoption";
import { hqAnsweredWrite } from "./remoteWrites";
import type { RetainedLookupAssignmentPlan } from "./retainedLookupAssignmentPlan";
import { settleLookupJsonWriteInTransaction } from "./store";

type AssignmentWriter = NonNullable<
	NonNullable<LookupJsonPublishInput["retained"]>["updateAssignments"]
>;
const stopBeforeSend = { writes: 0, stop: { kind: "not-verified" } } as const;
const needsReceipt = {
	writes: 1,
	stop: { kind: "assignment-receipt" },
} as const;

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
	since: LookupRestoreCursor;
	cancel?: AbortSignal;
	journal(): LookupJsonJournal;
}): AssignmentWriter {
	const { creds, key, desired, authorize, change, ownerDigest, cancel } = input;
	const { domain } = key;
	return async (native, destination, verifyInventory, bindings) => {
		const { retainedPolicy: policy, revision } = destination;
		if (!policy || revision === null || !(await change.namesUnchanged()))
			return stopBeforeSend;
		const restore = {
			binding: assignedLookupRevisionBinding(native),
			work: workbookWorkerRestoreBudget,
			cancel,
			authorizeSend: () => withAppTx(authorize),
		};
		const current = await readLookupOwnershipRevision(creds, domain, native, {
			...restore,
			since: input.since,
		});
		if ("success" in current)
			return { writes: 0, stop: { kind: "read-failed", error: current } };
		if (current.changed) return stopBeforeSend;

		const journal = input.journal();
		const admission = await journal.admit(
			{
				kind: "update-assignments",
				remoteId: native.id,
				tag: native.tag,
				beforeDigest: policy.ownerDigest,
				ownerDigest,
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
		const precondition = await verifyInventory();
		if (precondition) return unsent(precondition);
		const unmodified = await readLookupOwnershipRevision(
			creds,
			domain,
			native,
			{
				...restore,
				since: current.cursor,
			},
		);
		if ("success" in unmodified || unmodified.changed)
			return unsent(stopBeforeSend.stop);

		const uploaded = await uploadLookupTableWorkbook(
			creds,
			domain,
			change.workbook.open(),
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

		const openReview = async () => {
			await journal.settle(operationId, { kind: "review" }, answered);
			return needsReceipt;
		};
		if (await verifyInventory()) return openReview();
		const currentDestination = await journal.read();
		if (
			!currentDestination.retainedPolicy ||
			currentDestination.revision === null
		)
			return needsReceipt;
		const stop = await verifyRetainedLookupPublish({
			...desired,
			creds,
			key,
			table: native,
			revision: currentDestination.revision,
			policy: currentDestination.retainedPolicy,
			authorize,
			cancel,
			assignmentReceipt: {
				operationId,
				ownerDigest,
				checkNames: change.namesUnchanged,
				async finish(tx, ownershipCursor) {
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
		return stop ? openReview() : { writes: 1, stop: null };
	};
}
