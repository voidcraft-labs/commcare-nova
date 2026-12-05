import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { retainedSourceBody } from "@/lib/commcare/reader/__tests__/readerInput";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { loadApp, restoreApp, softDeleteApp } from "@/lib/db/apps";
import { birthAdoptedApp } from "@/lib/deployment/__tests__/adoptedBirth";
import { stopHere } from "@/lib/deployment/__tests__/stopHere";
import { loadReferenceDocument } from "@/lib/deployment/hqChanges/reference";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import {
	applySearchResultModeRepair,
	scanSearchIndexingReviews,
	scanSearchResultModeRepair,
	verifySearchResultModeRepair,
} from "../lib/searchResultModeRepair";
import {
	checkSearchResultsSourceFacts,
	searchResultModeAdoptions,
	searchResultsSourceFacts,
} from "../lib/searchResultsAdoption";
import { convertSearchResults } from "../migrations/step7-search-results.mjs";

const harness = setupAppStateTestDb("search_name_cutover_", {
	authSchema: "migrated",
});

it("carries an inactive adopted search by retained menu identity and stops a stale cutover", async () => {
	const actor = "bringer",
		projectId = "project-clinic",
		appId = testUuid("adopted-search");
	await harness.seedProjectMember(actor, projectId, "owner");
	await harness.seedProjectMember("another-actor", projectId, "editor");
	const birth = await birthAdoptedApp(harness, {
		appId,
		projectId,
		actorUserId: actor,
		target: { server: "production", domain: "clinic" },
		remoteAppId: "c".repeat(32),
	});
	const source = {
		...retainedSourceBody("shell/app-source"),
		modules: [
			{
				doc_type: "Module",
				unique_id: "a".repeat(32),
				name: { en: "Former title" },
				case_type: "patient",
				forms: [],
				search_config: { instance_name: "Région2", inline_search: false },
			},
		],
	};
	const bytes = Buffer.from(JSON.stringify(source));
	const db = harness.db();
	await db
		.updateTable("app_deployment_baselines")
		.set({
			source_gzip: gzipSync(bytes),
			source_bytes: bytes.length,
			source_digest: createHash("sha256").update(bytes).digest("hex"),
		})
		.where("deployment_id", "=", birth.deployment.deployment.id)
		.execute();
	const facts = await db.transaction().execute(searchResultsSourceFacts);
	expect(facts.targets).toHaveLength(1);
	expect(facts.targets[0]).not.toHaveProperty("resultMode");
	expect(
		(await db.transaction().execute(searchResultModeAdoptions)).targets[0]
			.resultMode,
	).toBeNull();
	expect(facts.targets[0].menus).toEqual([
		{ menu: birth.moduleUuid, uniqueId: "a".repeat(32), name: "Région2" },
	]);
	const old = {
		appId,
		modules: {
			[birth.moduleUuid]: { name: "Current title" },
			unrelated: { name: "Former title" },
		},
	};
	const address = { appId, projectId, purpose: "head" };
	const converted = convertSearchResults(
		old,
		{ searchResults: facts },
		address,
	);
	expect(converted.modules).toEqual({
		[birth.moduleUuid]: { name: "Current title", searchResultsName: "Région2" },
		unrelated: { name: "Former title" },
	});
	expect(
		convertSearchResults(converted, { searchResults: facts }, address),
	).toBe(converted);
	expect(
		convertSearchResults(
			old,
			{ searchResults: facts },
			{ ...address, projectId: "other-project" },
		),
	).toBe(old);
	await db
		.transaction()
		.execute((tx) => checkSearchResultsSourceFacts(tx, facts));
	for (const indexResults of [true, false]) {
		const activeBytes = Buffer.from(
			JSON.stringify({
				...source,
				profile: indexResults
					? {
							custom_properties: { "cc-index-case-search-results": "yes" },
						}
					: {},
				modules: source.modules.map((module) => ({
					...module,
					search_config: {
						...module.search_config,
						properties: [{ name: "village" }],
					},
				})),
			}),
		);
		await db
			.updateTable("app_deployment_baselines")
			.set({
				source_gzip: gzipSync(activeBytes),
				source_bytes: activeBytes.length,
				source_digest: createHash("sha256").update(activeBytes).digest("hex"),
			})
			.where("deployment_id", "=", birth.deployment.deployment.id)
			.execute();
		const active = await db.transaction().execute(searchResultModeAdoptions);
		expect(active.targets[0].resultMode).toBe(
			indexResults ? "requested" : "unindexed",
		);
		expect((await scanSearchResultModeRepair(appId)).entries).toHaveLength(
			indexResults ? 0 : 1,
		);
		expect(await scanSearchIndexingReviews(appId)).toEqual(
			indexResults
				? [
						{
							appId,
							deploymentId: birth.deployment.deployment.id,
							server: "production",
							domain: "clinic",
							state: "review-with-hq",
						},
					]
				: [],
		);
	}
	const base = await loadApp(appId);
	if (!base) throw new Error("The adopted app is missing.");
	await softDeleteApp(appId, actor);
	const plan = verifySearchResultModeRepair(
		await scanSearchResultModeRepair(appId),
	);
	const [entry] = plan.entries;
	if (!entry)
		throw new Error("The app should be recoverable with unindexed Search.");
	expect(await applySearchResultModeRepair(entry)).toBe("repaired");
	expect(await applySearchResultModeRepair(entry)).toBe("already-applied");
	await restoreApp(appId, actor);
	const repaired = await loadApp(appId);
	if (!repaired) throw new Error("The repaired app is missing.");
	const doc = hydratePersistedBlueprint(repaired.blueprint);
	expect(doc.appSettings.searchResultMode).toBe("unindexed");
	const reference = await loadReferenceDocument({
		appId,
		novaRevision: base.mutation_seq,
		head: { doc, seq: repaired.mutation_seq },
	});
	expect(reference).toMatchObject({
		kind: "ok",
		doc: { appSettings: { searchResultMode: "unindexed" } },
	});
	expect((await scanSearchResultModeRepair(appId)).entries).toEqual([]);
	await db
		.updateTable("app_deployment_baselines")
		.set({ observed_by: "another-actor" })
		.where("deployment_id", "=", birth.deployment.deployment.id)
		.execute();
	await expect(
		db.transaction().execute(searchResultsSourceFacts),
	).rejects.toThrow("verified source");
	expect(
		(
			await db
				.transaction()
				.execute((tx) => searchResultModeAdoptions(tx, { appId }))
		).targets,
	).toHaveLength(1);
	await db
		.updateTable("app_deployment_baselines")
		.set({ observed_by: actor })
		.where("deployment_id", "=", birth.deployment.deployment.id)
		.execute();
	await db
		.updateTable("app_deployment_resources")
		.set({ remote_missing_at: new Date() })
		.where("deployment_id", "=", birth.deployment.deployment.id)
		.execute();
	await expect(
		db.transaction().execute((tx) => checkSearchResultsSourceFacts(tx, facts)),
	).rejects.toThrow("Freeze the current targets again");
	expect(await db.transaction().execute(searchResultsSourceFacts)).toEqual({
		targets: [],
	});
});

it("recovers app-wide Search from a stopped adoption without menu overrides", async () => {
	const actor = "stopped-owner";
	const projectId = "project-stopped";
	const appId = testUuid("stopped-search");
	await harness.seedProjectMember(actor, projectId, "owner");
	const birth = await birthAdoptedApp(harness, {
		appId,
		projectId,
		actorUserId: actor,
		target: { server: "production", domain: "stopped-search" },
		remoteAppId: "c".repeat(32),
	});
	const bytes = Buffer.from(
		JSON.stringify({
			...retainedSourceBody("shell/app-source"),
			modules: [
				{
					doc_type: "Module",
					unique_id: "d".repeat(32),
					name: { en: "Search" },
					case_type: "patient",
					forms: [],
					search_config: {
						instance_name: "Region",
						properties: [{ name: "village" }],
					},
				},
			],
		}),
	);
	const db = harness.db();
	await db
		.updateTable("app_deployment_baselines")
		.set({
			source_gzip: gzipSync(bytes),
			source_bytes: bytes.length,
			source_digest: createHash("sha256").update(bytes).digest("hex"),
		})
		.where("deployment_id", "=", birth.deployment.deployment.id)
		.execute();
	await stopHere(birth.scope, birth.target);
	expect(
		await db
			.selectFrom("app_deployment_identities")
			.selectAll()
			.where("deployment_id", "=", birth.deployment.deployment.id)
			.execute(),
	).toEqual([]);
	const [entry] = (await scanSearchResultModeRepair(appId)).entries;
	if (!entry)
		throw new Error("The stopped adoption should still need its repair.");
	expect(await applySearchResultModeRepair(entry)).toBe("repaired");
	expect((await loadApp(appId))?.blueprint.appSettings.searchResultMode).toBe(
		"unindexed",
	);
});
