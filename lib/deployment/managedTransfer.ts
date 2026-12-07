import "server-only";
import { exactIndexesFromLookupRestore } from "@/lib/commcare/lookup/declarations";
import { withAppTx } from "@/lib/db/pg";
import { LookupError } from "@/lib/lookup/errors";
import { lookupStorageRefusal } from "@/lib/lookup/generations/budget";
import {
	type InventoryAccess,
	sourceChanged,
} from "@/lib/lookup/generations/scope";
import { transferGeneration } from "@/lib/lookup/generations/transfer";
import {
	type ManagedTableReview,
	takeOverManagedLookupTableInTransaction,
} from "@/lib/lookup/managed";
import { HQ_GLOBAL_INDEX_WORKBOOK_REQUIRED } from "@/lib/publish/managedData";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	beginLookupJsonSourceAdoption,
	retainedLookupPolicyOf,
} from "./lookupJsonSourceAdoption";
import { refreshSourceInventory } from "./managedInventory";

export async function transferManagedGeneration(
	access: InventoryAccess,
	review: ManagedTableReview,
) {
	try {
		const { origin, evidence, tag } = await withAppTx((tx) =>
			transferGeneration(tx, access),
		);
		const verified = await refreshSourceInventory(
			access,
			{
				...origin,
				tag,
				recoveredFromWorkbook:
					review.definition.hq?.source?.recoveredFromWorkbook,
			},
			review,
			true,
		);
		if (!verified.ok) return verified;
		const worker = verified.worker;
		if (!worker)
			throw Error("The verified transfer omitted its worker fixture.");
		if (verified.receipt.changed !== "nothing")
			return {
				ok: false as const,
				reason: "review-moved" as const,
				message:
					"The source table changed during verification. You can review the refreshed table before transferring its management.",
			};
		const indexes =
			new Set(worker.fields).size < worker.fields.length
				? exactIndexesFromLookupRestore(
						worker.fields,
						worker.indexedFieldSequence,
					)
				: undefined;
		if (indexes === null)
			throw new LookupError("managed_in_hq", HQ_GLOBAL_INDEX_WORKBOOK_REQUIRED);
		const binding = canonicalJsonDigest(evidence);
		await withAppTx(async (tx) => {
			const current = await transferGeneration(tx, access);
			if (canonicalJsonDigest(current.evidence) !== binding)
				return sourceChanged();
			const baseline = await beginLookupJsonSourceAdoption(
				tx,
				current.authority,
				access.tableId,
				current.source,
			);
			await takeOverManagedLookupTableInTransaction(
				tx,
				current.authority,
				access.tableId,
				review,
				new Date(),
				{
					sourceDigest: evidence.sourceDigest,
					indexedFields: worker.indexedFields,
					indexedDeclarations: indexes,
					generation: { access, evidence, observe: baseline.observe },
				},
			);
			await baseline.finish(
				retainedLookupPolicyOf(
					true,
					worker.fields,
					worker.indexedFields,
					indexes,
				),
			);
		});
		return { ok: true as const };
	} catch (error) {
		throw lookupStorageRefusal(error) ?? error;
	}
}
