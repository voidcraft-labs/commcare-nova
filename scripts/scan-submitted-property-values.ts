import "./lib/loadEnv";
import { Command } from "commander";
import { submittedPropertyInventory } from "@/lib/case-store/migrations/20261210020000_submitted_property_values";
import { closeCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { getAppDb } from "@/lib/db/pg";
import { runMain } from "./lib/main";
import { targetProdDb } from "./lib/prodDb";

const options = new Command()
	.description(
		"Count stored case declarations, legacy time spellings on cases, in the archive and in retained receipts and App Test sessions, and values that require the new reader.",
	)
	.option("--prod", "read production using the operator identity")
	.parse()
	.opts<{ prod?: boolean }>();
if (options.prod) targetProdDb();
runMain(async () => {
	try {
		console.log(
			JSON.stringify(await submittedPropertyInventory(await getAppDb())),
		);
	} finally {
		await closeCaseStoreDatabase();
	}
});
