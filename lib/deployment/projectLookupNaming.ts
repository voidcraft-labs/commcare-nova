import {
	type LookupWireNaming,
	lookupWireNaming,
} from "@/lib/commcare/lookup/naming";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { getLookupDefinitions } from "@/lib/lookup/service";
import type { LookupTableDefinition } from "@/lib/lookup/types";
import type { DeploymentScope } from "./store";

/**
 * What the tables `doc` reads are called on the wire, from the Project's
 * definitions in one snapshot, or `undefined` for an app that reads no
 * table, as `boundaryValidation.ts::prepareWithRegistry` names them, with
 * the definitions it was read from.
 */
export async function projectLookupNaming(
	scope: DeploymentScope,
	doc: BlueprintDoc,
): Promise<
	| {
			readonly naming: LookupWireNaming;
			readonly definitions: readonly LookupTableDefinition[];
	  }
	| undefined
> {
	const { tableIds } = extractLookupReferenceTargets(doc);
	if (tableIds.length === 0) return undefined;
	const snapshot = await getLookupDefinitions(
		{
			projectId: scope.projectId,
			actorId: scope.actorUserId,
			role: scope.role,
		},
		tableIds,
	);
	return {
		naming: lookupWireNaming(snapshot.definitions),
		definitions: snapshot.definitions,
	};
}
