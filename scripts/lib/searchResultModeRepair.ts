import { sql } from "kysely";
import {
	SEARCH_RESULT_MODE_REPAIR_ACTOR,
	SEARCH_RESULT_MODE_REPAIR_BATCH,
} from "@/lib/domain/searchResultMode";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { hqAdoptionRepair } from "./hqAdoptionRepair";
import { searchResultModeAdoptions } from "./searchResultsAdoption";

export const {
	apply: applySearchResultModeRepair,
	scan: scanSearchResultModeRepair,
	verify: verifySearchResultModeRepair,
} = hqAdoptionRepair({
	format: "hq-search-result-mode-1",
	actorId: SEARCH_RESULT_MODE_REPAIR_ACTOR,
	batchPrefix: SEARCH_RESULT_MODE_REPAIR_BATCH,
	reason: "Preserve Search results without case indexing",
	async appIds(tx, appId) {
		const { targets } = await searchResultModeAdoptions(tx, { appId });
		return targets
			.filter((target) => target.resultMode === "unindexed")
			.map((target) => target.app_id);
	},
	async recover(tx, { appId, projectId }, before) {
		const { targets } = await searchResultModeAdoptions(tx, { appId });
		const sources = targets.filter((target) => target.project_id === projectId);
		const basisDigest = canonicalJsonDigest(sources);
		const modes = new Set(sources.map((target) => target.resultMode));
		if (
			before.appSettings.searchResultMode !== undefined ||
			!modes.has("unindexed")
		)
			return { doc: before, basisDigest };
		if (modes.has("indexed"))
			throw new Error(
				"The retained HQ Search targets disagree about indexing.",
			);
		return {
			doc: {
				...before,
				appSettings: { ...before.appSettings, searchResultMode: "unindexed" },
			},
			basisDigest,
		};
	},
	checkMutations(mutations) {
		const mutation = mutations[0];
		if (
			mutations.length !== 1 ||
			mutation?.kind !== "setAppSettings" ||
			mutation.settings.searchResultMode !== "unindexed" ||
			Object.keys(mutation.settings).length !== 1
		)
			throw new Error("The repair would change more than Search indexing.");
	},
	async lockEvidence(tx) {
		await sql`LOCK TABLE public.app_deployments, public.app_deployment_resources,
			public.app_deployment_baselines, public.app_deployment_identities IN SHARE MODE`.execute(
			tx,
		);
	},
});
