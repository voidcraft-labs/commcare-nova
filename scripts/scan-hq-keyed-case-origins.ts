import "./lib/loadEnv";
import { writeFile } from "node:fs/promises";
import { Command } from "commander";
import { closeCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import {
	exportKeyedCaseIdentityArchive,
	readKeyedCaseIdentityArchive,
} from "./lib/keyedCaseIdentityArchive";
import { caseKeyCheckpointConnection } from "./lib/keyedCaseOriginCheckpoint";
import { keyedCaseOriginRepair } from "./lib/keyedCaseOriginRepair";
import { runMain } from "./lib/main";
import { targetProdDb } from "./lib/prodDb";

const options = new Command()
	.description("Scan saved HQ case-key evidence without changing any app.")
	.requiredOption("--out <path>")
	.option("--app <id>")
	.option("--identity-archive <path>")
	.option("--export-receipt <id>")
	.option("--prod")
	.parse()
	.opts<{
		out: string;
		app?: string;
		prod?: boolean;
		identityArchive?: string;
		exportReceipt?: string;
	}>();
if (options.prod) targetProdDb();
runMain(async () => {
	const checkpoint = caseKeyCheckpointConnection();
	try {
		const result = options.exportReceipt
			? await exportKeyedCaseIdentityArchive(options.exportReceipt)
			: await keyedCaseOriginRepair(
					await readKeyedCaseIdentityArchive(options.identityArchive),
					checkpoint,
				).scan(options.app);
		await writeFile(options.out, JSON.stringify(result, null, 2), {
			mode: 0o600,
			flag: "wx",
		});
		if (
			"entries" in result &&
			"digest" in result &&
			Array.isArray(result.entries)
		)
			console.log(
				JSON.stringify({ apps: result.entries.length, digest: result.digest }),
			);
	} finally {
		await Promise.all([closeCaseStoreDatabase(), checkpoint?.destroy()]);
	}
});
