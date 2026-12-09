/**
 * READ-ONLY: find the saved apps holding a submenu the commit gate now
 * refuses (`NESTED_MENU_GROUPED_ROOT_CASE_NOT_CHOSEN`,
 * `lib/commcare/validator/rules/groupedRootCase.ts`).
 *
 * The shape: a menu whose case list groups its cases and whose first form
 * opens a chosen case, with a submenu that never chooses that case itself
 * (another case type, a survey), where the menu also shows a form that opens
 * without a chosen case (a registration, a survey) or a submenu's forms that
 * read the group first. Every entry of the submenu reads the menu's chosen
 * case or cases, which no menu on the way asks for, so Web Apps and Android
 * stop as the worker chooses the submenu (or its form, where it shows its
 * forms in the menu). The gate admitted it before the rule, so saved apps may
 * hold it.
 *
 * For each app, in one read-only transaction: the persisted blueprint,
 * hydrated, through the same rule the gate runs. Prints one JSON line per
 * finding (app, submenu, root, the root's first form, what keeps the root
 * forms first, whether the submenu shows its forms in the root's screen and
 * whether the root's list chooses several cases), then a summary. Exit 0 when nothing is found, 1
 * when some app holds the shape, 2 when an app could not be read. Writes
 * nothing to the database.
 */
import "./lib/loadEnv";
import { Command } from "commander";
import { closeCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { groupedRootCaseNeverChosen } from "@/lib/commcare/validator/rules/groupedRootCase";
import { getAppDb } from "@/lib/db/pg";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { loadPersistedBlueprintReadOnly } from "./lib/loadPersistedBlueprint";
import { runMain } from "./lib/main";
import { targetProdDb } from "./lib/prodDb";

const options = new Command()
	.name("scan-grouped-root-submenus")
	.description(
		"Find saved apps with a submenu under a grouped menu that never asks for the case the submenu reads (read-only).",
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
		let affected = 0;
		const unreadable: string[] = [];
		for (const { id } of apps) {
			try {
				const findings = await db
					.transaction()
					.setIsolationLevel("repeatable read")
					.setAccessMode("read only")
					.execute(async (tx) => {
						const blueprint = await loadPersistedBlueprintReadOnly(tx, id);
						if (!blueprint) return [];
						return groupedRootCaseNeverChosen(
							hydratePersistedBlueprint(structuredClone(blueprint)),
							LOOKUP_CONTEXT_UNAVAILABLE,
						);
					});
				if (findings.length === 0) continue;
				affected += 1;
				for (const finding of findings)
					console.log(
						JSON.stringify({
							appId: id,
							submenu: finding.location.moduleUuid,
							submenuName: finding.location.moduleName,
							root: finding.details?.rootModuleUuid,
							rootName: finding.details?.rootModuleName,
							rootFirstForm: finding.details?.rootFormUuid,
							because: finding.details?.because ?? null,
							shownAbove: finding.details?.shownAbove === "true",
							several: finding.details?.several === "true",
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
