import { readFile } from "node:fs/promises";
import { z } from "zod";
import { getAppDb } from "@/lib/db/pg";
import { readCutoverTargetIdentityRows } from "@/lib/deployment/store";
import { targetIdentityReceiptDigest } from "@/lib/deployment/targetIdentity";
import { uuidSchema } from "@/lib/domain/uuid";

export async function readKeyedCaseIdentityArchive(path?: string) {
	if (path === undefined) return {};
	return z
		.record(uuidSchema, z.unknown())
		.parse(JSON.parse(await readFile(path, "utf8")));
}

/** Run on a restored checkpoint whose target identity still matches the
 * immutable import receipt. The archive carries no authority to change it. */
export async function exportKeyedCaseIdentityArchive(receiptId: string) {
	const id = uuidSchema.parse(receiptId);
	return (await getAppDb())
		.transaction()
		.setIsolationLevel("repeatable read")
		.setAccessMode("read only")
		.execute(async (tx) => {
			const receipt = await tx
				.selectFrom("hq_remote_writes as w")
				.innerJoin("app_deployments as d", (join) =>
					join
						.onRef("d.id", "=", "w.deployment_id")
						.onRef("d.app_id", "=", "w.app_id")
						.onRef("d.server", "=", "w.server")
						.onRef("d.domain", "=", "w.domain"),
				)
				.where("w.id", "=", id)
				.where("w.write_kind", "=", "import")
				.where("w.resource_kind", "=", "app")
				.where("w.accepted_remote_revision", "is not", null)
				.select([
					"w.app_id",
					"w.server",
					"w.deployment_id",
					"w.identity_digest",
				])
				.executeTakeFirstOrThrow();
			const identity = await readCutoverTargetIdentityRows(
				tx,
				receipt.deployment_id,
				{
					appId: receipt.app_id,
					server: receipt.server,
				},
			);
			if (targetIdentityReceiptDigest(identity) !== receipt.identity_digest)
				throw new Error(
					"This checkpoint does not contain the identities attached to that HQ import.",
				);
			const { caseKeyWires: _history, ...rows } = identity;
			return { [id]: rows };
		});
}
