import "./lib/loadEnv";
import { writeFile } from "node:fs/promises";
import { Command } from "commander";
import { closeCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { runMain } from "./lib/main";
import { targetProdDb } from "./lib/prodDb";
import {
	scanSearchIndexingReviews,
	scanSearchResultModeRepair,
} from "./lib/searchResultModeRepair";

const options = new Command()
	.description(
		"Scan saved HQ Search indexing settings without changing any app.",
	)
	.requiredOption("--out <path>")
	.option("--app <id>")
	.option("--prod")
	.parse()
	.opts<{ out: string; app?: string; prod?: boolean }>();
if (options.prod) targetProdDb();
runMain(async () => {
	try {
		const plan = await scanSearchResultModeRepair(options.app);
		const reviews = await scanSearchIndexingReviews(options.app);
		await writeFile(options.out, JSON.stringify(plan, null, 2), {
			mode: 0o600,
			flag: "wx",
		});
		console.log(
			JSON.stringify({
				apps: plan.entries.length,
				digest: plan.digest,
				reviews,
			}),
		);
	} finally {
		await closeCaseStoreDatabase();
	}
});
