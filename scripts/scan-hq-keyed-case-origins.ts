import "./lib/loadEnv";
import { writeFile } from "node:fs/promises";
import { Command } from "commander";
import { closeCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { scanKeyedCaseOriginRepair } from "./lib/keyedCaseOriginRepair";
import { runMain } from "./lib/main";
import { targetProdDb } from "./lib/prodDb";

const options = new Command()
	.description("Scan saved HQ case-key evidence without changing any app.")
	.requiredOption("--out <path>")
	.option("--app <id>")
	.option("--prod")
	.parse()
	.opts<{ out: string; app?: string; prod?: boolean }>();
if (options.prod) targetProdDb();
runMain(async () => {
	try {
		const plan = await scanKeyedCaseOriginRepair(options.app);
		await writeFile(options.out, JSON.stringify(plan, null, 2), {
			mode: 0o600,
			flag: "wx",
		});
		console.log(
			JSON.stringify({ apps: plan.entries.length, digest: plan.digest }),
		);
	} finally {
		await closeCaseStoreDatabase();
	}
});
