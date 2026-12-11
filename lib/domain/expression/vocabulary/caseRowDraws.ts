/**
 * The functions a device evaluates again each time it tests a case row or
 * works out a row's sort value, and that a case list therefore holds per row.
 *
 * `random()` and `uuid()` draw: Core evaluates each again on every
 * evaluation and caches neither (`XPathRandomFunc.evalBody`,
 * `XPathUuidFunc.evalBody`, both with `rootExpressionTypeIsCacheable`
 * false), so a list filter that calls one can answer differently for the same
 * case on a second check, and a calculated sort that calls one orders the
 * list anew each time it loads.
 *
 * `sleep()` waits: Core blocks for as many milliseconds as its first argument
 * reads and returns its second argument as it evaluated
 * (`XPathSleepFunc.evalBody`, also never cached), once for each case a filter
 * tests and once for each case's sort value. Its value is the same on every
 * check, so nothing that holds a draw's second answer apart (the chosen
 * case's check, `in` and `between`'s left side) treats it as one; Preview's
 * case store returns that value without waiting
 * (`compileExpression.ts::compileSleep`), since its lists run in the database
 * every Project shares.
 *
 * The admission cell that holds them in a device list filter and in the
 * calculated sort of a menu without Search (`cells.ts`, `caseRowDraw` and
 * `caseRowValueDraw`), the Preview check of a chosen case
 * (`formOpeningAction.ts`), the case store's compile of `in` and `between`
 * over a draw (`compilePredicate.ts::compileArmsReadingLeft`) and the notes
 * beside the filter and the sort all read these lists.
 */

import type { Expression } from "../types";
import { walkExpressionNodes } from "../walk";

export const CASE_ROW_DRAW_FUNCTIONS: ReadonlySet<string> = new Set([
	"random",
	"uuid",
]);

/** The function a device waits in for each case row it reads. */
export const CASE_ROW_PAUSE_FUNCTIONS: ReadonlySet<string> = new Set(["sleep"]);

/** Whether `expression` calls a function a device draws again on every
 *  check of every case. */
export function drawsPerCaseRowCheck(expression: Expression): boolean {
	return callsAny(expression, CASE_ROW_DRAW_FUNCTIONS);
}

/** Whether `expression` calls `sleep()`, which a device waits in for every
 *  case it reads and Preview does not. */
export function pausesPerCaseRow(expression: Expression): boolean {
	return callsAny(expression, CASE_ROW_PAUSE_FUNCTIONS);
}

function callsAny(expression: Expression, names: ReadonlySet<string>): boolean {
	let calls = false;
	walkExpressionNodes(expression, (node) => {
		if (node.kind === "call" && names.has(node.fn)) calls = true;
	});
	return calls;
}
