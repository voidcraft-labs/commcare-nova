import "server-only";

import {
	greatestFoldBaselineSeq,
	loadCanonicalBlueprintAtSequence,
} from "@/lib/agent/change-set/baseLoader";
import type { BlueprintDoc } from "@/lib/domain";
import {
	DeploymentFoldBindingChangedError,
	loadReferenceDocument,
} from "./hqChanges/reference";
import { type DeploymentScope, withDeploymentReadSnapshot } from "./store";
import type { DeploymentFoldBinding } from "./types";

export type PreviousInstallation =
	| { readonly kind: "ok"; readonly doc: BlueprintDoc }
	| { readonly kind: "moved" | "changed" | "unavailable" };

/** The document the destination's installations still run: the deployment's
 * published revision. At or above the app's greatest fold baseline it is
 * folded from there. Behind it, the stored edits can be in an earlier
 * release's dialect, so the document is the comparison the cutover certified
 * for this deployment (`hqChanges/reference.ts::loadReferenceDocument`),
 * never a fold through those edits. */
export async function previousInstallationDoc(
	scope: DeploymentScope,
	foldBinding: DeploymentFoldBinding | undefined,
	revision: number,
	head: { readonly doc: BlueprintDoc; readonly seq: number },
): Promise<PreviousInstallation> {
	return withDeploymentReadSnapshot<PreviousInstallation>(
		scope,
		"edit",
		async ({ db }) => {
			const horizon = await greatestFoldBaselineSeq(db, scope.appId);
			if (horizon === null || revision >= horizon) {
				const prior = await loadCanonicalBlueprintAtSequence(db, {
					appId: scope.appId,
					seq: revision,
					expectedDigest: null,
				});
				return prior.projectId === scope.projectId
					? { kind: "ok", doc: prior.doc }
					: { kind: "moved" };
			}
			if (foldBinding === undefined) return { kind: "unavailable" };
			const reference = await loadReferenceDocument({
				db,
				appId: scope.appId,
				novaRevision: revision,
				binding: foldBinding,
				head,
			}).catch((error: unknown) => {
				if (error instanceof DeploymentFoldBindingChangedError) return null;
				throw error;
			});
			if (reference === null) return { kind: "changed" };
			if (reference.kind === "app-moved") return { kind: "moved" };
			if (reference.kind !== "ok") return { kind: "unavailable" };
			return { kind: "ok", doc: reference.doc };
		},
	);
}
