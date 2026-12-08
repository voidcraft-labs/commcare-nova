/**
 * Where each function and gated arm may stand: one cell per reading and
 * subject. A cell is held, refused because CommCare cannot evaluate it there
 * (with the surface evidence), or refused by a Nova checker rule that names
 * what it withholds. The checker (`typeChecker.ts::admission`) and the
 * builder's menus read these cells and keep no list of their own;
 * `__tests__/cells.test.ts` lets the Nova refusals only shrink.
 */

import { type FunctionRow, functionRow } from "./functions";
import type { CallFunction } from "./names.generated";
import { CALL_FUNCTIONS } from "./names.generated";
import { siteFacts } from "./sites";

export type Cell =
	| { readonly verdict: "held" }
	| {
			readonly verdict: "refused";
			readonly owner: "commcare";
			/** The surface key that shows CommCare has no evaluation there. */
			readonly evidence: string;
	  }
	| {
			readonly verdict: "refused";
			readonly owner: "nova";
			/** The checker rule that withholds it. */
			readonly rule: string;
	  };

const HELD: Cell = { verdict: "held" };
const nova = (rule: string): Cell => ({
	verdict: "refused",
	owner: "nova",
	rule,
});

/**
 * The readings of a `call` in a record rule, by where the slot's value is
 * evaluated:
 * - `column`: a calculated column, which the case store compiles over each
 *   listed case (`lib/case-store/sql/compileExpression.ts`);
 * - `node-test`: a test of each device case row (`case-node-test`);
 * - `write-value`: the value a case change saves;
 * - `operation`: another member of a form's case change;
 * - `worker-search`: a Search setting the worker's device evaluates.
 */
export const CALL_READINGS = [
	"column",
	"node-test",
	"write-value",
	"operation",
	"worker-search",
] as const;
export type CallReading = (typeof CALL_READINGS)[number];

const CALL_RULES: Readonly<
	Record<CallReading, (row: FunctionRow, name: string) => boolean>
> = {
	column: (row) => row.caseStore !== undefined,
	"node-test": (row, name) =>
		name === "cond" ||
		row.caseStore === "math" ||
		row.caseStore === "datum-numeric" ||
		row.caseStore === "boolean" ||
		row.caseStore === "data",
	"write-value": (_row, name) => name === "cond",
	operation: (_row, name) =>
		name === "uuid" || name === "string-length" || name === "substr",
	"worker-search": (row) => row.searchScalar === true,
};

/** Whether a call of `fn` stands in a record rule at `reading`. */
export function callCell(reading: CallReading, fn: string): Cell {
	const row = functionRow(fn);
	return row !== undefined && CALL_RULES[reading](row, fn)
		? HELD
		: nova(`record-call:${reading}`);
}

/** `here()`: held where Core installs its handler. */
export function hereCell(slot: string): Cell {
	return siteFacts(slot).here
		? HELD
		: { verdict: "refused", owner: "commcare", evidence: "jr-handler:here" };
}

/** `matches-pattern`: held where the device's Pattern engine reads the rule. */
export function patternCell(slot: string): Cell {
	return siteFacts(slot).pattern ? HELD : nova("pattern-match-device");
}

/** An `if` or `switch` as a record rule's whole condition: held where the
 *  device chooses between clauses before a search is sent, or where
 *  CommCare's server search reads the slot. */
export function conditionalConditionCell(
	slot: string,
	serverSearch: boolean,
): Cell {
	return siteFacts(slot).devicePrompt || serverSearch
		? HELD
		: nova("record-conditional-condition");
}

export const held = (cell: Cell): boolean => cell.verdict === "held";

/** The call matrix: every stored call function at every reading. */
export function callMatrix(): Record<CallReading, Record<CallFunction, Cell>> {
	return Object.fromEntries(
		CALL_READINGS.map((reading) => [
			reading,
			Object.fromEntries(
				CALL_FUNCTIONS.map((fn) => [fn, callCell(reading, fn)]),
			),
		]),
	) as Record<CallReading, Record<CallFunction, Cell>>;
}
