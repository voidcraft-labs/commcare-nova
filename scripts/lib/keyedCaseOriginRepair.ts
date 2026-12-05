import { sql } from "kysely";
import {
	KEYED_CASE_ORIGIN_REPAIR_ACTOR,
	KEYED_CASE_ORIGIN_REPAIR_BATCH,
} from "@/lib/domain/caseOperationIdentity";
import { convertKeyedCaseOrigins } from "../migrations/step7-keyed-cases";
import { hqAdoptionRepair } from "./hqAdoptionRepair";
import { keyedCaseOriginFacts } from "./keyedCaseOriginScan";

export const {
	apply: applyKeyedCaseOriginRepair,
	scan: scanKeyedCaseOriginRepair,
	verify: verifyKeyedCaseOriginRepair,
} = hqAdoptionRepair({
	format: "hq-keyed-case-origin-1",
	actorId: KEYED_CASE_ORIGIN_REPAIR_ACTOR,
	batchPrefix: KEYED_CASE_ORIGIN_REPAIR_BATCH,
	reason: "Preserve the same keyed case across adopted forms",
	async appIds(tx, appId) {
		return (await keyedCaseOriginFacts(tx, { appId })).rows.map(
			(row) => row.appId,
		);
	},
	async recover(tx, coordinate, before) {
		const facts = await keyedCaseOriginFacts(tx, coordinate);
		return {
			doc: convertKeyedCaseOrigins(before, facts, coordinate),
			basisDigest: facts.digest,
		};
	},
	checkMutations(mutations) {
		if (
			mutations.length !== 1 ||
			mutations[0].kind !== "holdPlacements" ||
			mutations[0].holds.some(
				(hold) =>
					hold.target !== "case-operation" ||
					hold.placement?.kind !== "save-to-case" ||
					hold.placement.keyedCaseOrigin === undefined,
			)
		)
			throw new Error(
				"The repair would change more than retained case-key origins.",
			);
	},
	async lockEvidence(tx) {
		await sql`LOCK TABLE public.app_deployments, public.app_deployment_resources,
      public.app_deployment_baselines, public.app_deployment_keyed_case_ids IN SHARE MODE`.execute(
			tx,
		);
	},
});
