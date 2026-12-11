/**
 * READ-ONLY: find the saved apps holding an Android case list lookup the
 * commit gate now refuses (`CASE_LIST_DEVICE_LOOKUP_INVALID`, reason
 * `session-unloaded`, `lib/commcare/validator/rules/case-list/
 * caseListDeviceLookupSession.ts`).
 *
 * The shape: a case list whose Android lookup sends a value that reads the
 * worker's details (a worker field, or a calculation reading the session),
 * on a list no route into which loads the session. CommCare HQ's build
 * declares no session for a lookup value, so Android stops opening the list
 * (`proof/android/test_case_list_lookup.py::
 * test_lookup_worker_argument_uses_the_opening_command_instances`), and a
 * bring-in of the published app refuses it. The gate admitted it before the
 * rule, so saved apps may hold it.
 *
 * For each app, in one read-only transaction: the persisted blueprint,
 * hydrated, through the same verdict the gate rule acts on, for each menu. An
 * app on whose menu Nova's build stops is counted unreadable, never clean. Lookup
 * tables are named by their identities, as with no definitions loaded. Prints
 * one JSON line per finding (app, menu), then a summary. Exit 0 when nothing
 * is found, 1 when some app holds the shape, 2 when an app could not be
 * read. Writes nothing to the database.
 */
import "./lib/loadEnv";
import { Command } from "commander";
import { closeCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { lookupWireNaming } from "@/lib/commcare/lookup/naming";
import { caseListLookupSessionVerdict } from "@/lib/commcare/validator/rules/case-list/caseListDeviceLookupSession";
import { getAppDb } from "@/lib/db/pg";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { loadPersistedBlueprintReadOnly } from "./lib/loadPersistedBlueprint";
import { runMain } from "./lib/main";
import { targetProdDb } from "./lib/prodDb";

const options = new Command()
	.name("scan-lookup-session-unloaded")
	.description(
		"Find saved apps with an Android case list lookup that reads the worker's details on a list that never loads them (read-only).",
	)
	.option("--app <id>", "scan one app")
	.option("--prod", "read production as the operator IAM identity")
	.parse()
	.opts<{ app?: string; prod?: boolean }>();
if (options.prod) targetProdDb();

runMain(async () => {
	try {
		const db = await getAppDb();
		let query = db.selectFrom("apps").select("id").orderBy("id");
		if (options.app) query = query.where("id", "=", options.app);
		const apps = await query.execute();
		if (options.app && apps.length === 0)
			throw new Error(`No app has the id ${options.app}.`);
		const naming = lookupWireNaming([]);
		let affected = 0;
		const unreadable: string[] = [];
		for (const { id } of apps) {
			try {
				const verdicts = await db
					.transaction()
					.setIsolationLevel("repeatable read")
					.setAccessMode("read only")
					.execute(async (tx) => {
						const blueprint = await loadPersistedBlueprintReadOnly(tx, id);
						if (!blueprint) return [];
						const doc = hydratePersistedBlueprint(structuredClone(blueprint));
						return doc.moduleOrder.map((moduleUuid) => ({
							moduleUuid,
							menuName: doc.modules[moduleUuid]?.name,
							verdict: caseListLookupSessionVerdict(
								doc,
								moduleUuid,
								() => naming,
							),
						}));
					});
				// A menu Nova's build stops on cannot be judged: the app is
				// unreadable for this scan, never counted clean.
				const stopped = verdicts.find(
					(one) => one.verdict.kind === "unbuildable",
				);
				if (stopped?.verdict.kind === "unbuildable")
					throw new Error(
						`Nova's build stopped on menu ${stopped.moduleUuid}: ${stopped.verdict.error.message}`,
					);
				const findings = verdicts.filter(
					(one) => one.verdict.kind === "unloaded",
				);
				if (findings.length === 0) continue;
				affected += 1;
				for (const finding of findings)
					console.log(
						JSON.stringify({
							appId: id,
							menu: finding.moduleUuid,
							menuName: finding.menuName,
						}),
					);
			} catch (error) {
				unreadable.push(id);
				console.error(
					JSON.stringify({
						appId: id,
						error: error instanceof Error ? error.message : String(error),
					}),
				);
			}
		}
		console.log(
			JSON.stringify({
				scanned: apps.length,
				affected,
				unreadable: unreadable.length,
			}),
		);
		process.exitCode = unreadable.length ? 2 : affected ? 1 : 0;
	} finally {
		await closeCaseStoreDatabase();
	}
});
