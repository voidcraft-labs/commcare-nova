/**
 * The record dialect spells every function a record slot offers: in every
 * record slot of the admission fixture documents, each stored call the
 * slot's cells hold (`functionOffers.ts::offeredCalls`, through the commit
 * gate) prints under the slot's authoring scope and reads back to the same
 * tree, and a function the slot does not offer, written in the dialect, is
 * refused there by the checker in its own words. The failure this catches:
 * the model's dialect offering or refusing a function the builder and the
 * gate do not, or a held function the agent cannot read back.
 */
import { describe, expect, it } from "vitest";
import {
	admitsCallAt,
	CALL_ROWS,
	checkExpression,
	type Expression,
	type ExpressionOfKind,
	eq,
	functionCallSeed,
	literal,
	offeredCalls,
	slotContext,
	term,
} from "@/lib/domain/expression";
import { functionAvailabilitySentence } from "@/lib/domain/expression/functionAvailability";
import {
	admissionSites,
	FIXTURE_TABLE,
	FIXTURE_TABLE_COLUMN,
	siteKey,
} from "@/lib/domain/expression/vocabulary/__tests__/admissionFixture";
import { queryPrinter } from "../printQueryExpression";
import {
	parseQueryCaseNodeTest,
	parseQueryPredicate,
	parseQueryValue,
} from "../queryExpressions";
import { recordDialectRoundTrip, recordSlotScope } from "../recordRoundTrip";
import { expressionFunctionReference } from "../reference";

/** The fixture documents' one data table, as the authoring scope names it. */
const NO_TABLES = new Map([
	[
		FIXTURE_TABLE,
		{
			id: FIXTURE_TABLE,
			name: "Admission table",
			tag: "admission",
			columns: [
				{
					id: FIXTURE_TABLE_COLUMN,
					wireName: "admission_column",
					label: "Admission column",
					dataType: "text" as const,
				},
			],
		},
	],
]) as never;

/** A call as an author writes it: `cond()`'s tests are conditions (the
 *  function card's condition editors), where the gate's seed holds text. */
function authored(call: ExpressionOfKind<"call">): Expression {
	if (call.fn !== "cond") return call;
	return {
		...call,
		args: call.args.map((argument, index) =>
			index % 2 === 0 && index < call.args.length - 1
				? eq(term(literal("a")), term(literal("a")))
				: argument,
		),
	};
}

describe("the record dialect's functions", () => {
	const sites = admissionSites().flatMap((site) => {
		const context = slotContext(site.doc, site.ref, site.lookupTypes);
		return context === undefined || context.ruleSet !== "record"
			? []
			: [[siteKey(site), site, context] as const];
	});

	it("reaches record slots", () => {
		expect(sites.length).toBeGreaterThan(40);
	});

	it("prints and reads back every function each record slot offers", () => {
		const failures: string[] = [];
		for (const [key, site, context] of sites) {
			// A slot the dialect does not author (a case change's type guard)
			// has no authoring scope to print under.
			if (recordSlotScope(site.doc, site.ref, NO_TABLES) === undefined)
				continue;
			const condition = context.profile.expectation.kind === "condition";
			for (const offer of offeredCalls(context, admitsCallAt(context))) {
				const seed = authored(functionCallSeed(offer.name));
				const tree: Expression = condition ? eq(seed, seed) : seed;
				const verdict = recordDialectRoundTrip(
					site.doc,
					site.ref,
					tree,
					NO_TABLES,
				);
				if (verdict !== undefined)
					failures.push(`${key} ${offer.name}: ${verdict}`);
			}
		}
		expect(failures).toEqual([]);
	});

	it("leaves a function the slot does not offer to the checker", () => {
		const failures: string[] = [];
		for (const [key, site, context] of sites) {
			const scope = recordSlotScope(site.doc, site.ref, NO_TABLES);
			if (scope === undefined) continue;
			const offered = new Set(
				offeredCalls(context, admitsCallAt(context)).map((offer) => offer.name),
			);
			const condition = context.profile.expectation.kind === "condition";
			const nodeTest = site.ref.slot === "case_list_filter";
			for (const [fn] of CALL_ROWS) {
				if (offered.has(fn) || fn === "position") continue;
				const seed = functionCallSeed(fn);
				let text: string;
				try {
					text = queryPrinter(scope).value(seed);
				} catch {
					continue;
				}
				const written = condition ? `${text} = ${text}` : text;
				let read: Expression;
				try {
					read = nodeTest
						? parseQueryCaseNodeTest(written, scope)
						: condition
							? parseQueryPredicate(written, scope)
							: parseQueryValue(written, scope);
				} catch {
					// Refused as it is read, with the dialect's own words.
					continue;
				}
				const refused = checkExpression(read, context).errors.some(
					(error) => error.code === "arm-unavailable",
				);
				if (!refused) failures.push(`${key} ${fn}`);
			}
		}
		expect(failures).toEqual([]);
	});
});

describe("the authoring guide's function reference", () => {
	it("says where each stored function stands, from the cells", () => {
		for (const [fn] of CALL_ROWS)
			expect(expressionFunctionReference(fn), fn).toContain(
				functionAvailabilitySentence(fn),
			);
	});
});
