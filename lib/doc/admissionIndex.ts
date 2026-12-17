import type { Mutation } from "./types";

/** A single forward pass over one batch. Only PendingEdits retains these
 * functions between calls. It supplies an exact extension of the same
 * batch and drops the pass on any failure or fork. */
export function admissionIndex<T>(
	check: (mutation: Mutation, mutationIndex: number) => T | undefined,
) {
	let next = 0;
	return (batch: readonly Mutation[]): T | undefined => {
		for (; next < batch.length; next++) {
			const issue = check(batch[next], next);
			if (issue !== undefined) return issue;
		}
		return undefined;
	};
}
