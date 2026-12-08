/**
 * Where each function and gated arm may stand: one cell per subject, slot
 * (through its site, `sites.ts`) and the facts of the place it stands. A
 * cell is held, held within a scope the checker still finds, refused because
 * CommCare cannot evaluate it there (with the evidence that shows it), or
 * refused by a Nova checker rule that names what it withholds. The checker
 * (`typeChecker.ts::admission`) and the builder's menus read these cells;
 * `__tests__/cells.test.ts` holds them to the recorded baseline and lets the
 * Nova refusals only shrink.
 */

import { type FunctionRow, functionRow } from "./functions";
import {
	type ExpressionSite,
	type ExpressionSlotName,
	SITE_FACTS,
	type SiteCallReading,
	slotSite,
} from "./sites";

/** What a held cell still asks the checker to find where the expression
 *  stands:
 * - `row-position`: a row whose position `position()` reads, a choice
 *   candidate, a repeat entry, a case row or a restored record
 *   (`typeChecker.ts::rowPositionInScope`);
 * - `datetime-starting-value`: the whole starting value of a Date and time
 *   answer;
 * - `search-results`: a Results column whose Search supplies its results. */
export type CellScope =
	| "row-position"
	| "datetime-starting-value"
	| "search-results";

/** What shows CommCare cannot evaluate a subject at a site:
 * - `handler-not-installed`: the surface key lists every registration of
 *   the handler, and none of them evaluates the site
 *   (`sites.ts::SiteHere`);
 * - `not-registered`: CommCare HQ's case search registers no function by
 *   that name (the `csql-fn:*` keys of the surface). */
export type CellEvidence =
	| {
			readonly kind: "handler-not-installed";
			readonly key: `jr-handler:${string}`;
	  }
	| {
			readonly kind: "not-registered";
			readonly registry: "csql-fn";
			readonly name: string;
	  }
	/** Core reads the argument at `position` as text and fails on any other
	 *  class (`functions.ts`, `textArguments`); the function's vectors
	 *  substitute a number there and Core's golden answer is an error
	 *  (`vectors.ts`, `proof/native/core/FunctionVectorRuntimeTest.java`). */
	| {
			readonly kind: "argument-not-text";
			readonly key: `jr-fn:${string}`;
			readonly position: number;
	  };

export type Cell =
	| { readonly verdict: "held"; readonly within?: CellScope }
	| {
			readonly verdict: "refused";
			readonly owner: "commcare";
			readonly evidence: CellEvidence;
	  }
	| {
			readonly verdict: "refused";
			readonly owner: "nova";
			/** The checker rule that withholds it. */
			readonly rule: string;
	  };

const HELD: Cell = { verdict: "held" };
const heldWithin = (within: CellScope): Cell => ({ verdict: "held", within });
const nova = (rule: string): Cell => ({
	verdict: "refused",
	owner: "nova",
	rule,
});

/** A call's argument shape the checker recognizes:
 * - `answer-condition`: `boolean()` of one answer, as a condition;
 * - `case-leaf-text`: `string()` of a case value the submission reads;
 * - `search-result-sequence`: `join`, `sum`, `min` or `max` over a property
 *   of every Search result (`ruleSets.ts::searchResultCollectionArgument`). */
export type CallShape =
	| "answer-condition"
	| "case-leaf-text"
	| "search-result-sequence";

/** The facts of the place a call stands, beyond its slot. */
export interface CallFacts {
	/** The rule set at that node: a record rule, or form logic the device
	 *  evaluates. */
	readonly ruleSet: "record" | "form";
	/** The call tests each device case row (`case-node-test`). */
	readonly nodeTest: boolean;
	/** CommCare HQ's case search reads the slot (`SlotProfile.targets` holds
	 *  `CS`). */
	readonly serverSearch: boolean;
	/** Only CommCare HQ's case search reads it
	 *  (`profiles.ts::serverOnlySearchSlot`). */
	readonly serverOnly: boolean;
	readonly shape?: CallShape;
}

/** The record reading of each site: whether it holds a call of `row`. */
const CALL_READINGS: Readonly<
	Record<SiteCallReading, (row: FunctionRow, facts: CallFacts) => boolean>
> = {
	none: () => false,
	// The case store compiles every group over each listed case.
	column: (row) => row.caseStore !== undefined,
	operation: (row) => row.caseChange === "member",
	"write-value": (row) => row.caseChange !== undefined,
	"worker-search": (row) => row.searchScalar === true,
	// HQ's case search settles which calls it reads (`csqlFindings`).
	"server-search": (_row, facts) => facts.serverOnly,
};

/** A call that tests each device case row. */
function caseRowTest(row: FunctionRow): boolean {
	return (
		row.caseRowTest === true ||
		row.caseStore === "math" ||
		row.caseStore === "datum-numeric" ||
		row.caseStore === "boolean" ||
		row.caseStore === "data"
	);
}

/** Whether a call of `fn` stands at `site` with `facts`. */
export function siteCallCell(
	fn: string,
	site: ExpressionSite,
	facts: CallFacts,
): Cell {
	const row = functionRow(fn);
	if (row?.call !== true) return nova("call-not-stored");
	const at = SITE_FACTS[site];
	if (fn === "device-datetime-default")
		return site === "form-default" && facts.ruleSet === "form"
			? heldWithin("datetime-starting-value")
			: nova("device-datetime-default");
	if (facts.ruleSet === "form") return HELD;
	if (CALL_READINGS[at.calls](row, facts)) return HELD;
	if (facts.nodeTest && caseRowTest(row)) return HELD;
	if (facts.shape === "answer-condition") return HELD;
	if (
		facts.shape === "case-leaf-text" &&
		(site === "case-operation" || site === "case-write-value")
	)
		return HELD;
	if (facts.shape === "search-result-sequence" && site === "detail-column")
		return heldWithin("search-results");
	if (
		fn === "position" &&
		(at.rowPosition === "in-scope" ||
			(at.rowPosition === "device" && !facts.serverSearch))
	)
		return heldWithin("row-position");
	return nova(`record-call:${site}`);
}

/** Whether a call of `fn` stands in `slot` with `facts`. */
export function callCell(
	fn: string,
	slot: ExpressionSlotName,
	facts: CallFacts,
): Cell {
	return siteCallCell(fn, slotSite(slot), facts);
}

/** `here()`: held where Core installs its handler. */
export function siteHereCell(site: ExpressionSite): Cell {
	const here = SITE_FACTS[site].here;
	switch (here.kind) {
		case "installed":
			return HELD;
		case "unverified":
			return nova("here-site-unverified");
		case "absent":
			return {
				verdict: "refused",
				owner: "commcare",
				evidence: { kind: "handler-not-installed", key: "jr-handler:here" },
			};
		case "server":
			return {
				verdict: "refused",
				owner: "commcare",
				evidence: { kind: "not-registered", registry: "csql-fn", name: "here" },
			};
	}
}

export function hereCell(slot: ExpressionSlotName): Cell {
	return siteHereCell(slotSite(slot));
}

/** `matches-pattern`: held in form logic, which Core evaluates with its
 *  Java Pattern engine, and in a record rule where the device's Pattern
 *  engine reads the rule. */
export function sitePatternCell(
	site: ExpressionSite,
	ruleSet: "record" | "form",
): Cell {
	return ruleSet === "form" || SITE_FACTS[site].pattern
		? HELD
		: nova("pattern-match-device");
}

export function patternCell(
	slot: ExpressionSlotName,
	ruleSet: "record" | "form",
): Cell {
	return sitePatternCell(slotSite(slot), ruleSet);
}

/** An `if` or `switch` as a record rule's whole condition: held where the
 *  device chooses between clauses before a search is sent, or where
 *  CommCare's server search reads the slot. */
export function siteConditionalConditionCell(
	site: ExpressionSite,
	serverSearch: boolean,
): Cell {
	return SITE_FACTS[site].devicePrompt || serverSearch
		? HELD
		: nova("record-conditional-condition");
}

export function conditionalConditionCell(
	slot: ExpressionSlotName,
	serverSearch: boolean,
): Cell {
	return siteConditionalConditionCell(slotSite(slot), serverSearch);
}

/** What an argument holds once Core unpacks it, as far as the place it
 *  stands decides: text, a number, a yes or no, a date, a node-set (whose
 *  one node unpacks to its text), a sequence, or a class only the data
 *  decides. */
export type ArgumentClass =
	| "text"
	| "number"
	| "boolean"
	| "date"
	| "nodes"
	| "sequence"
	| "unknown";

/** Whether `fn` takes an argument of `argumentClass` at `position`. Core
 *  fails for every input where a position it reads as text holds a number,
 *  a yes or no or a date; a sequence passes only where Core reads the
 *  argument through `getSequence`. A class only the data decides is held,
 *  and the evaluators fail the row Core fails. */
export function argumentCell(
	fn: string,
	position: number,
	argumentClass: ArgumentClass,
): Cell {
	const row = functionRow(fn);
	if (row?.textArguments?.includes(position) !== true) return HELD;
	const sequenceRead = row.manyArguments?.(position + 1).has(position) === true;
	const fails =
		argumentClass === "number" ||
		argumentClass === "boolean" ||
		argumentClass === "date" ||
		(argumentClass === "sequence" && !sequenceRead);
	return fails
		? {
				verdict: "refused",
				owner: "commcare",
				evidence: {
					kind: "argument-not-text",
					key: `jr-fn:${fn}`,
					position,
				},
			}
		: HELD;
}

export const held = (cell: Cell): boolean => cell.verdict === "held";
