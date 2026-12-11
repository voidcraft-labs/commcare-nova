/**
 * The functions a device draws anew each time it tests a case row:
 * `random()` and `uuid()`. Core evaluates each again on every evaluation and
 * caches neither (`XPathRandomFunc.evalBody`, `XPathUuidFunc.evalBody`, both
 * with `rootExpressionTypeIsCacheable` false), so a list filter that calls
 * one can answer differently for the same case on a second check, and a
 * calculated sort that calls one orders the list anew each time it loads. The
 * admission cell that holds them in a device list filter and in the
 * calculated sort of a menu without Search (`cells.ts`, `caseRowDraw` and
 * `caseRowValueDraw`), the Preview check of a chosen case
 * (`formOpeningAction.ts`), the case store's compile of `in` and `between`
 * over one (`compilePredicate.ts::compileArmsReadingLeft`) and the notes
 * beside the filter and the sort all read this one list.
 */

import type { Expression } from "../types";
import { walkExpressionNodes } from "../walk";

export const CASE_ROW_DRAW_FUNCTIONS: ReadonlySet<string> = new Set([
	"random",
	"uuid",
]);

/** Whether `expression` calls a function a device draws again on every
 *  check of every case. */
export function drawsPerCaseRowCheck(expression: Expression): boolean {
	let draws = false;
	walkExpressionNodes(expression, (node) => {
		if (node.kind === "call" && CASE_ROW_DRAW_FUNCTIONS.has(node.fn))
			draws = true;
	});
	return draws;
}
