/**
 * What every authoring surface offers of the function table at one place:
 * the builder's function card, the XPath editor's completions, the record
 * dialect's guide and the docs' function reference all read these, so a
 * function is offered where its admission cell (`vocabulary/cells.ts`)
 * holds it and nowhere else.
 *
 * A cell answers for the place's facts (`CallFacts`); this module reads
 * those facts off an `ExpressionContext` exactly as the checker does
 * (`typeChecker.ts::callFacts`) for a call that has no special argument
 * shape. The shapes the checker recognizes beside a cell (`boolean()` of one
 * answer, `string()` of a case value in a case change, a sequence over every
 * Search result) are authored by their own cards and dialect spellings,
 * never offered as a bare function.
 *
 * A held cell that still names a scope (`CellScope`) is offered only where
 * the commit gate admits the function's seed, because the scope is a fact
 * of the document the cell cannot see.
 */
import { eq, literal, term } from "./builders";
import type { ExpressionContext } from "./context";
import { serverOnlySearchSlot } from "./profiles";
import { checkExpression, wholeExpressionPosition } from "./typeChecker";
import type { Expression, ExpressionOfKind } from "./types";
import {
	type CallFacts,
	type Cell,
	type CellScope,
	callCell,
	held,
	hereCell,
	siteCallCell,
	siteHereCell,
} from "./vocabulary/cells";
import {
	FUNCTION_ROW_ENTRIES,
	type FunctionName,
	type FunctionRow,
	type XPathType,
} from "./vocabulary/functions";
import type { CallFunction } from "./vocabulary/names.generated";
import {
	type ExpressionSite,
	type ExpressionSlotName,
	SITE_FACTS,
	SLOT_SITES,
} from "./vocabulary/sites";

/** One function a place offers, with the scope its cell still names. */
export interface FunctionOffer {
	readonly name: CallFunction;
	readonly row: FunctionRow;
	readonly within?: CellScope;
}

/** The facts of a place for a call with no special argument shape, as the
 *  checker reads them (`typeChecker.ts::callFacts`). A case list filter that
 *  only the device reads tests each device case row with every expression
 *  it holds (`wholeExpressionPosition`). */
export function placeCallFacts(ctx: ExpressionContext): CallFacts {
	return {
		ruleSet: ctx.ruleSet,
		nodeTest:
			ctx.ruleSet === "record" &&
			wholeExpressionPosition(ctx) === "case-node-test",
		serverSearch: ctx.profile.targets.has("CS"),
		serverOnly: serverOnlySearchSlot(ctx.profile),
	};
}

/** The functions the document stores as the `call` arm, in table order. */
export const CALL_ROWS: readonly (readonly [CallFunction, FunctionRow])[] =
	FUNCTION_ROW_ENTRIES.filter(
		([, row]) => row.call === true,
	) as readonly (readonly [CallFunction, FunctionRow])[];

/** The cell of a call of `name` at `ctx`. */
export function placeCallCell(
	name: CallFunction,
	ctx: ExpressionContext,
): Cell {
	return callCell(name, ctx.slot.slot, placeCallFacts(ctx));
}

/** The least number of arguments an author gives `row`: its least arity,
 *  except a weighted checklist, which CommCare evaluates only with at least
 *  one condition and weight after its range
 *  (`typeChecker.ts`, `weighted-checklist-without-factors`). */
export function leastAuthoredArity(name: string, row: FunctionRow): number {
	return name === "weighted-checklist"
		? row.minArgs + (row.argumentStep ?? 2)
		: row.minArgs;
}

/** A literal that stands for an argument of `type`. */
function argumentLiteral(type: XPathType | undefined): Expression {
	return term(literal(type === "number" ? 1 : "a"));
}

/** The call a function is first authored as: its least authored arity,
 *  each argument a literal of its parameter's type. */
export function functionCallSeed(name: CallFunction): ExpressionOfKind<"call"> {
	const row = CALL_ROWS.find(([candidate]) => candidate === name)?.[1];
	if (row === undefined) throw new Error(`${name} is not a stored call.`);
	return {
		kind: "call",
		fn: name,
		args: Array.from({ length: leastAuthoredArity(name, row) }, (_, index) =>
			argumentLiteral(row.paramTypes?.[index]),
		),
	};
}

/**
 * The stored calls `ctx` offers, in table order: each whose cell holds it
 * at this place, and, for a cell that still names a scope, whose seed
 * `admits` accepts there. `admits` is the commit gate's verdict on a
 * candidate at this place (the builder's `admitExpressionChange`, or
 * `expressionEditVerdict` over the slot).
 *
 * Inside a row query the slot itself does not read (`nested`,
 * {@link insideRowQuery}), the checker can read a call with facts the
 * context does not carry: a test of each case row the device restores, or
 * form logic the device evaluates for a Search prompt (`typeChecker.ts`,
 * the `cases` arm). There a call whose cell refuses it at the slot's facts
 * is still offered when the gate admits its seed, so the offer is the
 * gate's own verdict at every depth.
 */
export function offeredCalls(
	ctx: ExpressionContext,
	admits: (candidate: ExpressionOfKind<"call">) => boolean,
	options: { readonly nested?: boolean } = {},
): readonly FunctionOffer[] {
	const offers: FunctionOffer[] = [];
	for (const [name, row] of CALL_ROWS) {
		const cell = placeCallCell(name, ctx);
		if (cell.verdict !== "held") {
			if (options.nested === true && admits(functionCallSeed(name)))
				offers.push({ name, row });
			continue;
		}
		if (cell.within !== undefined && !admits(functionCallSeed(name))) continue;
		offers.push(
			cell.within === undefined
				? { name, row }
				: { name, row, within: cell.within },
		);
	}
	return offers;
}

/** The commit gate's admission of a call standing alone at `ctx`: no
 *  refusal of where it stands or how many arguments it takes. A condition
 *  slot compares the call, so a type the slot wants is not asked of it. */
export function admitsCallAt(
	ctx: ExpressionContext,
): (candidate: Expression) => boolean {
	return (candidate) => {
		const placed =
			ctx.profile.expectation.kind === "condition"
				? eq(candidate, candidate)
				: candidate;
		let errors: ReturnType<typeof checkExpression>["errors"];
		try {
			errors = checkExpression(placed, ctx).errors;
		} catch {
			return false;
		}
		return !errors.some((error) => error.code === "arm-unavailable");
	};
}

/** Whether `at` stands inside a row query of the expression rooted at
 *  `root`: a filter of cases, table rows, groups or places that binds a row
 *  the slot does not bind itself. */
export function insideRowQuery(
	at: ExpressionContext,
	root: ExpressionContext,
): boolean {
	return at.rows.length > root.rows.length;
}

/** Whether `ctx` holds a call of `name` before its arguments are known: its
 *  cell holds it here, whatever scope the cell still names. */
export function callHeldAt(name: string, ctx: ExpressionContext): boolean {
	return CALL_ROWS.some(
		([candidate]) => candidate === name && held(placeCallCell(candidate, ctx)),
	);
}

/**
 * The XPath function names a form-logic editor offers at `ctx`: every name
 * the form parser reads, less the stored calls and handlers whose cell
 * refuses them here. A name the parser reads as an arm of its own (`if`,
 * `concat`, `today`, …) or as a path's root stands wherever form logic
 * stands; `here()` stands where Core installs its handler.
 */
export function offeredXPathFunctions(
	ctx: ExpressionContext,
	admits: (candidate: ExpressionOfKind<"call">) => boolean,
	admitsHere: (candidate: Expression) => boolean = () => true,
): ReadonlySet<string> {
	const calls = new Set<string>(
		offeredCalls(ctx, admits).map((offer) => offer.name),
	);
	const names = new Set<string>();
	for (const [name, row] of FUNCTION_ROW_ENTRIES) {
		if (row.call === true) {
			if (calls.has(name)) names.add(name);
			continue;
		}
		if (row.surface.kind === "handler") {
			// The worker's location is a value of its own (`{ kind: "here" }`),
			// held where its cell holds it and the platforms read it.
			if (
				name === "here" &&
				held(hereCell(ctx.slot.slot)) &&
				admitsHere({ kind: "here" })
			)
				names.add(name);
			continue;
		}
		names.add(name);
	}
	return names;
}

/** Where a function stands, site by site, for the guide and the docs: each
 *  site with the places (`any`, a case row test, a record rule's place
 *  only CommCare HQ's case search reads) whose facts hold it. Computed from
 *  the same cells the checker reads. */
export interface FunctionSiteSummary {
	readonly site: ExpressionSite;
	readonly cell: Cell;
	/** At a site CommCare HQ's case search reads only on a menu that searches
	 *  with no search condition of its own (`when-searchable`), the cell
	 *  there; `cell` is the device's. */
	readonly withSearch?: Cell;
}

/** A site's facts for a call with no special shape: its own rule set, no
 *  row test, and CommCare HQ's case search as the site states it. */
function siteFacts(site: ExpressionSite): CallFacts {
	const facts = SITE_FACTS[site];
	return {
		ruleSet: facts.ruleSet,
		nodeTest: site === "detail-node-test",
		serverSearch: facts.serverSearch === "always",
		serverOnly: site === "server-search",
	};
}

/** Every site, with the cell a call of `name` has there. */
export function functionSites(
	name: FunctionName,
): readonly FunctionSiteSummary[] {
	return (Object.keys(SITE_FACTS) as ExpressionSite[]).map((site) => {
		if (name === "here") return { site, cell: siteHereCell(site) };
		const facts = siteFacts(site);
		const cell = siteCallCell(name, site, facts);
		return SITE_FACTS[site].serverSearch === "when-searchable"
			? {
					site,
					cell,
					withSearch: siteCallCell(name, site, {
						...facts,
						serverSearch: true,
					}),
				}
			: { site, cell };
	});
}

/** The slots that evaluate at `site`, in slot order. */
export function siteSlots(site: ExpressionSite): readonly ExpressionSlotName[] {
	return (Object.keys(SLOT_SITES) as ExpressionSlotName[]).filter(
		(slot) => SLOT_SITES[slot] === site,
	);
}
