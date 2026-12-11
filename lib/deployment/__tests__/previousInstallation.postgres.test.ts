/**
 * The document a publish reads for the languages a destination's old
 * installations still run (the "prepare languages" step of a publish that
 * moves an installation to new languages).
 *
 * Contract: at or above the app's greatest fold baseline it is the fold at
 * the published revision. Behind it, the stored edits can be in an earlier
 * release's dialect, so it is the comparison the cutover certified for the
 * deployment, and without one the publish says it needs those languages.
 *
 * Plausible failure: the publish folds the published revision through stored
 * edits this release refuses, and the person gets an invariant error where a
 * sentence and a way forward belong. Every app published before a cutover is
 * behind that cutover's fold baseline.
 */

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	writeEarlierReleaseBatch,
	writeHorizonOverSavedApp,
} from "@/lib/agent/change-set/__tests__/foldHorizonFixture";
import {
	greatestFoldBaselineSeq,
	loadCanonicalBlueprintAtSequence,
} from "@/lib/agent/change-set/baseLoader";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { commitGuardedBatch, loadApp } from "@/lib/db/apps";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import {
	admitMutationBatch,
	MutationWireCanonicalityError,
} from "@/lib/doc/mutationAdmission";
import { repairAuthoringBaseline } from "@/scripts/lib/repairAuthoringBaselines";
import { loadReferenceDocument } from "../hqChanges/reference";
import { previousInstallationDoc } from "../previousInstallation";
import { readAppBaseline } from "../store";
import { birthAdoptedApp } from "./adoptedBirth";
import { certifyFold } from "./certifiedFold";

const h = setupAppStateTestDb("previous_installation_", {
	authSchema: "migrated",
});

const OWNER = "installation-owner";
const PROJECT = "installation-project";

async function head(appId: string) {
	const loaded = await loadApp(appId);
	if (loaded === null) throw new Error(`No app ${appId}.`);
	return {
		doc: hydratePersistedBlueprint(loaded.blueprint),
		seq: loaded.mutation_seq,
	};
}

describe("previousInstallationDoc", () => {
	it("reads a publication behind the fold baseline from its certified comparison", async () => {
		const appId = testUuid("installation-certified-app");
		const target = { server: "india", domain: "installations" } as const;
		await h.seedProjectMember(OWNER, PROJECT, "owner");
		const { scope } = await birthAdoptedApp(h, {
			appId,
			projectId: PROJECT,
			actorUserId: OWNER,
			target,
			remoteAppId: "a".repeat(32),
		});
		await certifyFold(h.db(), appId);
		const baseline = await readAppBaseline(scope, target);
		if (
			!baseline ||
			baseline.origin === "unread" ||
			baseline.novaRevision === null ||
			!baseline.foldBinding
		)
			throw new Error("Expected the certified comparison.");
		const horizon = await greatestFoldBaselineSeq(h.db(), appId);
		expect(horizon).not.toBeNull();
		expect(baseline.novaRevision).toBeLessThan(horizon ?? 0);
		// After the cutover the person adds a language in Nova: the head holds
		// it, the installations HQ still runs do not.
		await commitGuardedBatch({
			appId,
			actorUserId: OWNER,
			expectedProjectId: PROJECT,
			kind: "autosave",
			batchId: testUuid("installation added language"),
			mutations: admitMutationBatch([
				{ kind: "addLanguage", language: { language: "fra" }, wireCode: "fr" },
			]),
		});
		const current = await head(appId);
		expect(current.doc.localization?.languageOrder).toContain("fra");
		const reference = await loadReferenceDocument({
			appId,
			novaRevision: baseline.novaRevision,
			binding: baseline.foldBinding,
			head: current,
		});
		if (reference.kind !== "ok")
			throw new Error("Expected the certified reference document.");
		const prior = await previousInstallationDoc(
			scope,
			baseline.foldBinding,
			baseline.novaRevision,
			current,
		);
		expect(prior).toEqual({ kind: "ok", doc: reference.doc });
		if (prior.kind !== "ok") throw new Error("Expected the earlier document.");
		// The languages are the published revision's, never the head's.
		expect(prior.doc.localization?.languageOrder ?? []).not.toContain("fra");
		expect(prior.doc.localization?.wireCodes ?? {}).not.toHaveProperty("fra");
	});

	it("says the earlier publication is unavailable where its history is unreadable and nothing certified it", async () => {
		const appId = testUuid("installation-unreadable-app");
		await h.seedProjectMember(OWNER, PROJECT, "owner");
		await h.seedApp({ id: appId, owner: OWNER, project_id: PROJECT });
		await repairAuthoringBaseline(appId);
		await commitGuardedBatch({
			appId,
			actorUserId: OWNER,
			expectedProjectId: PROJECT,
			kind: "autosave",
			batchId: testUuid("installation readable edit"),
			mutations: admitMutationBatch([
				{ kind: "setAppName", name: "Field visits" },
			]),
		});
		const published = await writeEarlierReleaseBatch(
			h.db(),
			appId,
			Array.from({ length: 40 }, (_, index) =>
				index === 31
					? { kind: "renameField", uuid: testUuid("retired"), newId: "x" }
					: { kind: "setAppName", name: "Field visits" },
			),
			OWNER,
		);
		const horizon = await writeHorizonOverSavedApp(h.db(), appId);
		expect(published).toBeLessThan(horizon);
		// The fold a publish read before: it meets the stored batch this
		// release refuses and throws an invariant error at the person.
		await expect(
			loadCanonicalBlueprintAtSequence(h.db(), {
				appId,
				seq: published,
				expectedDigest: null,
			}),
		).rejects.toBeInstanceOf(MutationWireCanonicalityError);
		const scope = {
			appId,
			projectId: PROJECT,
			actorUserId: OWNER,
			role: "owner",
		} as const;
		expect(
			await previousInstallationDoc(
				scope,
				undefined,
				published,
				await head(appId),
			),
		).toEqual({ kind: "unavailable" });
	});

	it("folds a publication at or above the fold baseline as before", async () => {
		const appId = testUuid("installation-current-app");
		await h.seedProjectMember(OWNER, PROJECT, "owner");
		await h.seedApp({ id: appId, owner: OWNER, project_id: PROJECT });
		await repairAuthoringBaseline(appId);
		const saved = await commitGuardedBatch({
			appId,
			actorUserId: OWNER,
			expectedProjectId: PROJECT,
			kind: "autosave",
			batchId: testUuid("installation published edit"),
			mutations: admitMutationBatch([
				{ kind: "setAppName", name: "Published visits" },
			]),
		});
		await commitGuardedBatch({
			appId,
			actorUserId: OWNER,
			expectedProjectId: PROJECT,
			kind: "autosave",
			batchId: testUuid("installation later edit"),
			mutations: admitMutationBatch([
				{ kind: "setAppName", name: "Visits after the publish" },
			]),
		});
		const scope = {
			appId,
			projectId: PROJECT,
			actorUserId: OWNER,
			role: "owner",
		} as const;
		const prior = await previousInstallationDoc(
			scope,
			undefined,
			saved.seq,
			await head(appId),
		);
		expect(prior).toMatchObject({
			kind: "ok",
			doc: { appName: "Published visits" },
		});
	});
});
