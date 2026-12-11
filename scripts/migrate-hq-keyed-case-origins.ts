import "./lib/loadEnv";
import { readFile } from "node:fs/promises";
import { Command } from "commander";
import { closeCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { readKeyedCaseIdentityArchive } from "./lib/keyedCaseIdentityArchive";
import { caseKeyCheckpointConnection } from "./lib/keyedCaseOriginCheckpoint";
import { keyedCaseOriginRepair } from "./lib/keyedCaseOriginRepair";
import { runMain } from "./lib/main";

const options = new Command()
	.description(
		"Verify or apply the forward HQ case-key repair using the reviewed scan.",
	)
	.requiredOption("--plan <path>")
	.requiredOption("--digest <sha256>")
	.option("--identity-archive <path>")
	.option("--execute")
	.parse()
	.opts<{
		plan: string;
		digest: string;
		execute?: boolean;
		identityArchive?: string;
	}>();
runMain(async () => {
	const checkpoint = caseKeyCheckpointConnection();
	try {
		const repair = keyedCaseOriginRepair(
			await readKeyedCaseIdentityArchive(options.identityArchive),
			checkpoint,
		);
		const plan = repair.verify(
			JSON.parse(await readFile(options.plan, "utf8")),
		);
		if (plan.digest !== options.digest)
			throw new Error("The plan does not match the reviewed digest.");
		// The scan named these apps instead of planning them: nothing is applied.
		for (const { appId, evidence } of plan.needsEvidence ?? [])
			console.log(
				JSON.stringify({
					appId,
					result: "needs-evidence",
					need: evidence.need,
				}),
			);
		for (const entry of plan.entries) {
			const result =
				options.execute === true ? await repair.apply(entry) : "reviewed";
			console.log(JSON.stringify({ appId: entry.appId, result }));
		}
	} finally {
		await Promise.all([closeCaseStoreDatabase(), checkpoint?.destroy()]);
	}
});
