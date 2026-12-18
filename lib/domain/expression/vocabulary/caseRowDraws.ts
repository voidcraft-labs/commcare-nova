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
 * A draw is drawn once for each time Core evaluates a printed call of it, and
 * the wire prints some operands more than once (`fromExpression.ts`), so a
 * draw there is drawn as often as the device reaches its prints. These are
 * every such arm, each with what the case store does there:
 *
 * - `in`'s left side, once in each value's equality, and `between`'s, once
 *   in each bound's comparison. The case store compiles a draw in each arm
 *   (`compilePredicate.ts::compileArmsReadingLeft`).
 * - A `switch`'s subject, once in each case's test of the chain
 *   `if(on = w1, t1, if(on = w2, t2, f))`, which Core tests in order until
 *   one holds (`switchTests`, also where a switch is an operand of a moment's
 *   text in `instant.ts`). The case store tests a draw of its own in each
 *   case, in order (`compileExpression.ts::switchDispatch`).
 * - `quotient`'s operands, printed `if(r = 0, l div r, (l - (l mod r)) div r)`:
 *   the divisor twice or three times, the dividend once or twice. The case
 *   store compiles that print where an operand draws
 *   (`compileExpression.ts::printedQuotient`).
 * - A `within-distance` unit, once in each of the nine tests of
 *   `metersBound`, in order. The case store tests a draw of its own in each
 *   (`compilePredicate.ts::drawnUnitFactor`).
 * - A `within-distance` center, eight times: the shape and range checks of
 *   `geopoint.ts::validGeopointCenter` and both comparisons of `distance()`,
 *   in one conjunction. The case store tests a draw of its own at each print
 *   a device reaches, in order, and fails the list where a print fails on a
 *   device (`compilePredicate.ts::drawnCenterWithin`).
 * - A calculated selection of `multi-select-contains`, once in each value's
 *   `selected(P, v)`. The case store tests a draw of its own for each value
 *   (`compilePredicate.ts::compileMultiSelectContains`).
 * - The text of a moment Core parses (`instant.ts`: `instantMicros`,
 *   `deviceInstantText`, `blankGuard`, `coercedTextInstant`), printed once
 *   for each field the parse reads. The printer and the case store build
 *   those reads together (`instantFields.ts`). The store follows the same
 *   tests for a blank, a date alone, an offset and a fraction, drawing
 *   again only for the fields reached. A typed date or date and time
 *   prints a `coalesce` to unpack it before formatting. That call and
 *   each authored `coalesce` evaluate every argument once, then evaluate
 *   through the first present one again (`XPathFuncExpr.evaluateArguments`,
 *   `XpathCoalesceFunc.evalBody`, `compileExpression.ts::compileCoalesce`).
 *   A blank guard is a separate read and skips the unpacking if blank.
 * - The values ahead of a node-set a `coalesce` hands to `sum`
 *   (`emptyRows.ts::guardNodeSetConsumer`), printed in the guard and in the
 *   call. No slot the case store evaluates holds `sum` where it holds a
 *   draw (`__tests__/caseRowDraws.test.ts`), so the store never meets one.
 *
 * Some prints a draw meets once: a `within-distance` radius, `number(<d>)`,
 * which the case store binds once (`compilePredicate.ts::compileDistanceMeters`).
 * `is-blank` spelled `present-and-not-empty` prints its value in `count()`
 * and in `string()`, but Core's `count` refuses a value that is no node-set,
 * so a draw there fails before its second print. A related count's `where`
 * is printed for the parent and for the children, each evaluated on its own
 * rows, as the case store evaluates it.
 *
 * The admission cell that holds them in a device list filter and in the
 * calculated sort on the device, including Search results (`cells.ts`,
 * `caseRowDraw` and `caseRowValueDraw`), the Preview check of a chosen case
 * (`formOpeningAction.ts`), the case store's compile of the arms above and
 * the notes beside the filter and the sort all read these lists.
 */

import type { ExpressionNode } from "../children";
import type { Expression } from "../types";
import { walkExpression, walkExpressionNodes } from "../walk";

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

export function isRowClock(node: ExpressionNode): boolean {
	return (
		node.kind === "now" ||
		node.kind === "today" ||
		node.kind === "date-coerce" ||
		node.kind === "datetime-coerce" ||
		node.kind === "format-date" ||
		node.kind === "date-add" ||
		(node.kind === "literal" &&
			(node.data_type === "datetime" || node.data_type === "date"))
	);
}

/** A deferred comparison can hit a device clock's evaluation limit
 * even when no explicit wait occurs. */
export function mayDeferCaseCalculation(expression: Expression): boolean {
	let waits = false;
	let draws = false;
	let clock = false;
	walkExpression(expression, {
		visitExpression(node) {
			clock ||= isRowClock(node);
			if (node.kind !== "call") return;
			waits ||= CASE_ROW_PAUSE_FUNCTIONS.has(node.fn);
			draws ||= CASE_ROW_DRAW_FUNCTIONS.has(node.fn);
		},
		visitTerm(node) {
			// Type information belongs to the compiler. A comparison
			// can lower a timestamp property with no clock literal.
			clock ||= node.kind !== "literal" || isRowClock(node);
		},
	});
	return waits || (draws && clock);
}

function callsAny(expression: Expression, names: ReadonlySet<string>): boolean {
	let calls = false;
	walkExpressionNodes(expression, (node) => {
		if (node.kind === "call" && names.has(node.fn)) calls = true;
	});
	return calls;
}
