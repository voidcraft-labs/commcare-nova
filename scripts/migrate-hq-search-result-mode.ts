import "./lib/loadEnv";
import { readFile } from "node:fs/promises";
import { Command } from "commander";
import { closeCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { runMain } from "./lib/main";
import {
	applySearchResultModeRepair,
	verifySearchResultModeRepair,
} from "./lib/searchResultModeRepair";

const options = new Command()
	.description(
		"Verify or apply the forward HQ Search indexing repair using the reviewed scan.",
	)
	.requiredOption("--plan <path>")
	.requiredOption("--digest <sha256>")
	.option("--execute")
	.parse()
	.opts<{ plan: string; digest: string; execute?: boolean }>();
runMain(async () => {
	try {
		const plan = verifySearchResultModeRepair(
			JSON.parse(await readFile(options.plan, "utf8")),
		);
		if (plan.digest !== options.digest)
			throw new Error("The plan does not match the reviewed digest.");
		for (const entry of plan.entries) {
			const result =
				options.execute === true
					? await applySearchResultModeRepair(entry)
					: "reviewed";
			console.log(JSON.stringify({ appId: entry.appId, result }));
		}
	} finally {
		await closeCaseStoreDatabase();
	}
});
