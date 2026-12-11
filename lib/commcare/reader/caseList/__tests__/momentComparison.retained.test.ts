/**
 * A moment ordered against a moment, `now() > '2020-01-01T00:00:00.000Z'`,
 * in each record slot of the retained `hq-case-lists` base's Patients list
 * that takes a condition or a value: the list's filter, a calculated sort, a
 * detail tab's display condition, a conditional column's condition, a
 * calculated column, the menu's display condition and, over `hq-search`, the
 * search button's display condition.
 *
 * Contract: each slot holds the comparison as Nova's comparison of moments,
 * and the reading names the first publish's `instant-comparison` change at
 * the slot. Core evaluates every one of these slots with the same XPath
 * evaluator, per case (`NodeEntityFactory.getEntity` for a sort,
 * `Detail.isRelevant` through `EntityScreen.getLongDetailList` for a tab):
 * HQ's text orders `now()`'s day count against a text Core reads as NaN
 * (`XPathCmpExpr.evalRaw`, `FunctionUtils.toNumeric`), so it is false on every
 * case, and the moments Nova's publish prints are ordered as Nova's Preview
 * orders them. The plausible failures: a sort whose identity is keyed by
 * HQ's text while a re-read of Nova's print keys it by the printed text
 * (`read-back-differs`, fixed-point), the same for a conditional column's
 * row, and a tab condition Nova's print could not spell as HQ's source
 * spells it (`unrecognized` at `schema:DetailTab.relevant`).
 */
import { describe, expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { readForLane } from "@/proof/reader/laneReading";

type Json = Record<string, unknown>;
type Detail = { short: Json; long: Json };

const MOMENT = "now() > '2020-01-01T00:00:00.000Z'";

/** The tree every slot holds for `MOMENT`. */
const HELD = {
	kind: "gt",
	left: { kind: "now" },
	right: {
		kind: "term",
		term: {
			kind: "literal",
			value: "2020-01-01T00:00:00.000Z",
			data_type: "datetime",
		},
	},
};

/** The value at `path` inside `value`, or undefined where a step is missing. */
function pick(value: unknown, ...path: readonly (string | number)[]): unknown {
	return path.reduce<unknown>(
		(at, key) =>
			at === null || typeof at !== "object"
				? undefined
				: (at as Record<string | number, unknown>)[key],
		value,
	);
}

async function readWith(
	base: string,
	change: (app: { modules: Json[] }) => void,
) {
	const input = laneInputOf(retainedBase(base));
	const body = input.source.body;
	if (body === undefined) throw new Error("The base holds its app source.");
	const app = JSON.parse(body) as { modules: Json[] };
	change(app);
	return readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(app) },
	});
}

function patients(app: { modules: Json[] }): Detail {
	const menu = app.modules[0];
	if (menu === undefined) throw new Error("The base holds menu 0.");
	return menu.case_details as Detail;
}

/** Each slot: how the condition is saved there, where the first publish
 *  changes it, and the tree the reading holds there. */
const SLOTS = [
	[
		"a calculated sort",
		(condition: string) => (app: { modules: Json[] }) => {
			patients(app).short.sort_elements = [
				{
					field: "",
					type: "plain",
					direction: "ascending",
					blanks: "first",
					display: { en: "" },
					sort_calculation: `if(${condition}, 0, 1)`,
					doc_type: "SortElement",
				},
			];
		},
		"/menu/0/case_details/short/sort_elements/0/sort_calculation",
		(list: Json) => pick(list, "calculatedSorts", 0, "expression", "cond"),
	],
	[
		"a detail tab's display condition",
		(condition: string) => (app: { modules: Json[] }) => {
			patients(app).long.tabs = [
				{
					doc_type: "DetailTab",
					header: { en: "Tab" },
					starting_index: 0,
					has_nodeset: false,
					nodeset: "",
					nodeset_case_type: "",
					nodeset_filter: "",
					relevant: condition,
				},
			];
		},
		"/menu/0/case_details/long/tabs/0/relevant",
		(list: Json) => pick(list, "detailTabs", 0, "displayCondition"),
	],
	[
		"a conditional column's condition",
		(condition: string) => (app: { modules: Json[] }) => {
			const column = (patients(app).short.columns as Json[])[3] as Json;
			column.format = "conditional-enum";
			column.enum = [
				{
					key: condition,
					value: { en: "Late" },
					alt_text: {},
					doc_type: "MappingItem",
				},
			];
		},
		"/menu/0/case_details/short/columns/3/enum/0/key",
		(list: Json) =>
			pick(
				(list.columns as Json[]).find((column) => "mapping" in column),
				"mapping",
				0,
				"when",
			),
	],
	[
		"the list's filter",
		(condition: string) => (app: { modules: Json[] }) => {
			patients(app).short.filter = condition;
		},
		"/menu/0/case_details/short/filter",
		(list: Json) => list.filter,
	],
	[
		"a calculated column",
		(condition: string) => (app: { modules: Json[] }) => {
			const column = (patients(app).short.columns as Json[])[4] as Json;
			column.field = `if(${condition}, 'after', 'before')`;
		},
		"/menu/0/case_details/short/columns/4/field",
		(list: Json) =>
			pick(
				(list.columns as Json[]).find(
					(column) =>
						column.kind === "calculated" &&
						JSON.stringify(column.expression).includes('"now"'),
				),
				"expression",
				"cond",
			),
	],
] as const;

/** The condition alone, and beside a condition with no moment in it. */
const SHAPES = [
	["alone", MOMENT, (held: unknown) => held],
	[
		"beside a neutral condition",
		`${MOMENT} and village = 'north'`,
		(held: unknown) => (held as { clauses: unknown[] }).clauses[0],
	],
] as const;

describe("a moment ordered against a moment in a record slot", () => {
	for (const [slot, save, place, heldOf] of SLOTS)
		for (const [shape, condition, moment] of SHAPES)
			it(`holds ${shape} in ${slot}, naming the first publish's change there`, async () => {
				const reading = await readWith("hq-case-lists", save(condition));
				if (reading.kind !== "read")
					throw new Error(
						`Expected the slot held, the reading was ${reading.kind}: ${JSON.stringify(
							reading.kind === "account"
								? reading.findings.map((one) => [one.code, one.detail])
								: reading,
						)}`,
					);
				const uuid = reading.doc.moduleOrder[0];
				const list =
					uuid === undefined
						? undefined
						: reading.doc.modules[uuid]?.caseListConfig;
				expect(moment(heldOf(list as Json))).toEqual(HELD);
				expect(
					reading.firstPublishPlaces.find(
						(one) => one.id === "instant-comparison",
					)?.places,
				).toContain(place);
			}, 180_000);

	it.each([
		["the menu's display condition", "hq-case-lists", "/menu/0/module_filter"],
		[
			"the search button's display condition",
			"hq-search",
			"/menu/0/search_config/search_button_display_condition",
		],
	] as const)(
		"holds it in %s",
		async (_slot, base, place) => {
			const reading = await readWith(base, (app) => {
				const menu = app.modules[0] as Json;
				if (base === "hq-case-lists") menu.module_filter = MOMENT;
				else
					(menu.search_config as Json).search_button_display_condition = MOMENT;
			});
			expect(reading.kind).toBe("read");
			if (reading.kind !== "read") return;
			expect(
				reading.firstPublishPlaces.find(
					(one) => one.id === "instant-comparison",
				)?.places,
			).toContain(place);
		},
		180_000,
	);
});
