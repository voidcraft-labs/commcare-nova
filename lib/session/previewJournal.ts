import type { BuilderSessionState } from "./store";

/** The committed journal tip a device read can use before announcing the
 * write. A sync or a newer receipt wins even when a save arrives late. */
export function journalAfterSubmission(
	state: Pick<
		BuilderSessionState,
		"previewJournalGeneration" | "previewUnsyncedEntries"
	>,
	run: string,
	generation: string,
	entry: string,
	receipt: Parameters<BuilderSessionState["notePreviewSubmission"]>[3],
): BuilderSessionState["previewUnsyncedEntries"] {
	const held = state.previewUnsyncedEntries;
	if (
		generation !== state.previewJournalGeneration ||
		(held?.run === run && BigInt(held.order) >= BigInt(receipt.order))
	)
		return held;
	return { run, generation, last: entry, ...receipt };
}
