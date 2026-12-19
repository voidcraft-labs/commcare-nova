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

import {
	CASE_ROW_DRAW_FUNCTIONS,
	CASE_ROW_PAUSE_FUNCTIONS,
} from "./caseRowDraws";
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
 * - `search-results`: a Results column whose Search supplies its results.
 * - `search-runtime`: Core works out this subtree before HQ sees the query. */
export type CellScope =
	| "row-position"
	| "datetime-starting-value"
	| "search-runtime"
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
	/** The slot uses Search (`SlotProfile.targets` holds `CS`), including
	 *  a device sort evaluated on the returned cases. */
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
	// RemoteQuerySessionManager evaluates an assertion with Core's full
	// XPath dispatcher. Its arguments still need a supplied instance, and
	// position() still needs a row.
	if (site === "search-prompt-check" && fn !== "position") return HELD;
	if (CALL_READINGS[at.calls](row, facts)) return HELD;
	if (facts.nodeTest && caseRowTest(row)) return HELD;
	// A device draw or wait per case row (`caseRowDraws.ts`): `random()` and
	// `uuid()`, which Core evaluates anew each time and caches nowhere, and
	// `sleep()`, which waits each time and returns its second argument, as a
	// test of each row (the list filter) or as each row's value (a calculated
	// sort). A shared filter goes to HQ's case search, which registers none
	// of them. An independent sort always runs on the device, including on
	// Search results after HQ has applied the separate request order.
	if (
		(CASE_ROW_DRAW_FUNCTIONS.has(fn) || CASE_ROW_PAUSE_FUNCTIONS.has(fn)) &&
		(facts.nodeTest
			? at.caseRowDraw && !facts.serverSearch
			: at.caseRowValueDraw)
	)
		return HELD;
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
	const pattern = SITE_FACTS[site].pattern;
	if (ruleSet === "form" || pattern === true) return HELD;
	return pattern === "search-runtime"
		? heldWithin(pattern)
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

export const held = (cell: Cell): boolean => cell.verdict === "held";
