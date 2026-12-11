import type { RetainedMediaPlacement } from "@/lib/domain/mediaPlacement";
import type { ReadContext } from "./context";

type Candidate =
	| RetainedMediaPlacement
	| (() => RetainedMediaPlacement | undefined);
const placed = new WeakMap<ReadContext, Candidate[]>();

/** Readers record the physical slot where they resolve a path. The assembled
 * app keeps those slots only when the path affects installed availability. */
export function recordMediaPlacementCandidate(
	ctx: ReadContext,
	file: Candidate,
): void {
	const files = placed.get(ctx) ?? [];
	files.push(file);
	placed.set(ctx, files);
}

export function mediaPlacementCandidates(
	ctx: ReadContext,
): readonly RetainedMediaPlacement[] {
	return (placed.get(ctx) ?? []).flatMap((candidate) => {
		const file = typeof candidate === "function" ? candidate() : candidate;
		return file ? [file] : [];
	});
}
