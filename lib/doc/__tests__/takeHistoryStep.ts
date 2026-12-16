import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDocState, HistoryAction } from "@/lib/doc/store";
import {
	type HistoryStepResult,
	runHistoryStep,
} from "@/lib/routing/historyStep";

/** The applied result of a history step. */
export type AppliedHistoryStep = Extract<
	HistoryStepResult,
	{ kind: "applied" }
>;

/**
 * Take an undo or a redo the way the builder takes it: the store offers the
 * step's batch, the commit gate checks it against the document on screen, and
 * the store publishes the candidate the gate checked. An editor with no lookup
 * tables in the Project takes it. Throws with the gate's message when the step
 * is refused, deferred to the identity-move dialog, or has nothing to take.
 */
export function takeHistoryStep(
	store: { getState: () => BlueprintDocState },
	action: HistoryAction,
): AppliedHistoryStep {
	const result = runHistoryStep(store.getState(), action, {
		canEdit: true,
		lookupCommitState: {
			kind: "unmanaged",
			lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
		},
	});
	if (result.kind === "applied") return result;
	if (result.kind === "refused")
		throw new Error(`The ${action} was refused: ${result.message}`);
	if (result.kind === "deferred")
		throw new Error(
			`The ${action} moves ${result.moves.length} held identities and waits for the identity-move dialog.`,
		);
	throw new Error(`There is nothing to ${action}.`);
}
