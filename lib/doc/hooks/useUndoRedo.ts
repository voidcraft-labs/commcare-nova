/**
 * Reactive undo/redo availability. Components toggle toolbar disabled states
 * off these two booleans.
 */

"use client";

import { useBlueprintDocFlags } from "./useBlueprintDoc";

/** `true` when there is a step the author can take back. */
export function useCanUndo(): boolean {
	return useBlueprintDocFlags((flags) => flags.canUndo);
}

/** `true` when a taken-back step can be reapplied. */
export function useCanRedo(): boolean {
	return useBlueprintDocFlags((flags) => flags.canRedo);
}
