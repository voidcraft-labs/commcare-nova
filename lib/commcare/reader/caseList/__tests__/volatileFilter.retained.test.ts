/**
 * `random()` in a case list's filter, over the retained `hq-case-lists` base
 * (Patients, a list the device filters) and the retained `hq-search` base
 * (menus that search: one whose results open after the list, one whose
 * Search is inline, one with a search condition of its own that matches
 * every case).
 *
 * Contract: a filter that draws `random()` per case is held as CommCare runs
 * it (the 2026-12-08 ruling on volatile functions): both workers test each
 * case with a fresh draw as the list loads (`XPathRandomFunc.evalBody`; the
 * walks `proof/formplayer/test_case_list_aggregates.py::test_web_apps_draws_a_random_filter_for_each_case_on_each_load`,
 * `proof/formplayer/test_inline_result_column.py::test_inline_results_draw_a_random_list_filter_for_each_case_on_each_load`
 * and `proof/android/test_case_lists.py::test_android_draws_a_random_filter_for_each_case`),
 * so the reading holds the call under the held filter entry and no finding
 * stands. HQ's build never sends a list filter to its case search
 * (`remote_requests.py::_build_datum_nodeset`), so a menu that searches holds
 * it too, with its search condition kept apart from the filter. The
 * plausible failure: the filter refused as a value outside Nova's predicate
 * (`detail-filter-value-outside-predicate`, `call:random`), which held what
 * Nova checks against what CommCare runs, or, on a menu that searches,
 * judged as the search's condition before the search is read.
 */
import { describe, expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { expandDoc } from "@/lib/commcare/expander";
import { lookupWireNaming } from "@/lib/commcare/lookup/naming";
import { slotContext } from "@/lib/domain/expression/context";
import { findingLine } from "@/lib/publish/hqFindingCopy";
import { type LaneReading, readForLane } from "@/proof/reader/laneReading";

type Json = Record<string, unknown>;

/** The Search base also holds lookup-backed prompts on other menus. */
function publish(reading: Extract<LaneReading, { kind: "read" }>) {
	return expandDoc(reading.doc, {
		lookupNaming: lookupWireNaming(reading.lookup?.definitions ?? []),
	});
}

/** The base's reading with menu `menu`'s list and detail changed by
 *  `change`. */
async function readWithDetails(
	base: string,
	menu: number,
	change: (details: { short: Json; long: Json }) => void,
) {
	const input = laneInputOf(retainedBase(base));
	const body = input.source.body;
	if (body === undefined) throw new Error("The base holds its app source.");
	const app = JSON.parse(body) as { modules: Json[] };
	const stored = app.modules[menu];
	if (stored === undefined) throw new Error(`The base holds menu ${menu}.`);
	change(stored.case_details as { short: Json; long: Json });
	return readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(app) },
	});
}

function readWithFilter(base: string, menu: number, filter: string) {
	return readWithDetails(base, menu, (details) => {
		details.short.filter = filter;
	});
}

it("keeps a Search result's unstable child set out of a device child count", async () => {
	const reading = await readWithFilter("hq-search", 2, "count(*) > 5");
	if (reading.kind !== "account")
		throw new Error(`Expected findings, the reading was ${reading.kind}.`);
	expect(findingLine(reading.findings[0]).sentence).toContain("Search result");
	expect(reading.findings).toMatchObject([
		{
			code: "menus-and-case-lists/detail-filter-value-outside-predicate",
			place: { kind: "case-list" },
		},
	]);
}, 180_000);

it("distinguishes the row's ordinal from a missing child's position", async () => {
	const row = await readWithFilter("hq-case-lists", 0, "position() = 1");
	if (row.kind !== "read") throw new Error(row.kind);
	const menu = row.doc.modules[row.doc.moduleOrder[0]];
	expect(menu.caseListConfig?.filter).toMatchObject({
		kind: "eq",
		left: { kind: "call", fn: "position", args: [] },
	});
	const child = await readWithFilter(
		"hq-case-lists",
		0,
		"position(phone) >= 0",
	);
	if (child.kind !== "account") throw new Error(child.kind);
	expect(findingLine(child.findings[0]).sentence).toContain("position()");
	expect(child.findings).toMatchObject([
		{
			code: "menus-and-case-lists/detail-filter-value-outside-predicate",
			place: { kind: "case-list" },
		},
	]);
}, 180_000);

it("keeps the delay of a calculated cell separate from the list's filter and order", async () => {
	const reading = await readWithDetails("hq-case-lists", 0, ({ short }) => {
		(short.columns as Json[]).push({
			doc_type: "DetailColumn",
			model: "case",
			format: "plain",
			field: "sleep(1, case_name)",
			header: { en: "Delayed name" },
			useXpathExpression: true,
		});
	});
	if (reading.kind !== "account") throw new Error(reading.kind);
	expect(findingLine(reading.findings[0]).sentence).toContain(
		"wait on each row",
	);
	expect(reading.findings).toMatchObject([
		{
			code: "menus-and-case-lists/usexpathexpression-field-xpath-outside-valueexpression",
			place: { kind: "case-list" },
		},
	]);
}, 180_000);

const DRAWN = {
	kind: "gt",
	left: { kind: "call", fn: "random", args: [] },
	right: { kind: "term", term: { kind: "literal", value: 0.5 } },
};

describe("a case list filter that draws random()", () => {
	it.each([
		["hq-case-lists", 0, "a list with no search"],
		["hq-search", 0, "a menu whose search results open after the list"],
		["hq-search", 2, "a menu whose Search is inline"],
		["hq-search", 4, "a menu whose own search condition matches every case"],
	] as const)(
		"holds random() > 0.5 as the list's filter of %s menu %i (%s), with no finding",
		async (base, index, _why) => {
			const reading = await readWithFilter(base, index, "random() > 0.5");
			if (reading.kind !== "read")
				throw new Error(
					`Expected the filter held, the reading was ${reading.kind}: ${JSON.stringify(
						reading.kind === "account"
							? reading.findings.map((one) => [one.code, one.detail])
							: reading,
					)}`,
				);
			const uuid = reading.doc.moduleOrder[index];
			const menu = uuid === undefined ? undefined : reading.doc.modules[uuid];
			expect(menu?.caseListConfig?.filter).toEqual(DRAWN);
			if (uuid === undefined) return;
			// The search, where there is one, never sends the filter: its condition
			// is its own, so the gate holds the call as the device runs it.
			const context = slotContext(
				reading.doc,
				{ entity: "module", uuid, slot: "case_list_filter" },
				new Map(),
			);
			expect(context?.profile.targets.has("CS")).toBe(false);
		},
		180_000,
	);
});

/**
 * `now()` ordered against a number in a case list filter. Core orders a
 * `Date` against a number by its day count (`XPathCmpExpr.evalRaw` through
 * `FunctionUtils.toNumeric`, `DateUtils.daysSinceEpoch`), so `now() > 20000`
 * asks whether today is after day 20000; Nova's comparison of moments reads
 * the number as microseconds since 1970, and its print of the source's
 * spelling (`now() > '1970-01-01T00:00:00.020Z'`) is text Core reads as no
 * number at all. The plausible failure: the reading stops at the list's
 * read-back (`unrecognized` at `schema:Detail.filter`), or holds a filter
 * that means another moment. Retain the actual comparison in the list's
 * filter, sort and tab condition, including through the publish check.
 */
describe("a case list filter that orders now() against a number", () => {
	it.each([
		"now() > 0",
		"0 < now()",
		"now() > 20000",
		"now() >= 20000.5",
		"now() > -1",
	])(
		"keeps %s as Core's day comparison",
		async (filter) => {
			const reading = await readWithFilter("hq-case-lists", 0, filter);
			if (reading.kind !== "read")
				throw new Error(`Expected a reading, got ${reading.kind}.`);
			const menu = reading.doc.modules[reading.doc.moduleOrder[0]];
			expect(menu.caseListConfig?.filter).toMatchObject({
				heldCoreComparison: true,
			});
		},
		180_000,
	);

	const SLOTS = [
		[
			"a calculated sort",
			(condition: string) => (details: { short: Json; long: Json }) => {
				details.short.sort_elements = [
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
		],
		[
			"a detail tab's display condition",
			(condition: string) => (details: { short: Json; long: Json }) => {
				details.long.tabs = [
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
		],
	] as const;

	it.each(SLOTS)(
		"keeps now() > 20000 in %s",
		async (_slot, change) => {
			const reading = await readWithDetails(
				"hq-case-lists",
				0,
				change("now() > 20000"),
			);
			expect(reading.kind).toBe("read");
		},
		180_000,
	);

	it("holds now() against a moment", async () => {
		const reading = await readWithFilter(
			"hq-case-lists",
			0,
			"now() > '2020-01-01T00:00:00.000Z'",
		);
		expect(reading.kind).toBe("read");
	}, 180_000);
});

/**
 * `uuid()` in a case list's filter. Core names a new identifier each time it
 * evaluates the call (`XPathUuidFunc.evalBody`, which nothing caches), so
 * each case of the list is tested with its own, as `random()` draws; HQ's
 * case search registers no `uuid`, so a searching menu holds it as the
 * device runs it (the walks `proof/formplayer/test_case_list_aggregates.py::test_web_apps_tests_each_case_with_a_fresh_uuid_on_each_load`,
 * `::test_web_apps_tests_each_case_against_its_own_uuid_on_each_load_and_choice`
 * and `proof/android/test_case_lists.py::test_android_tests_each_case_with_a_fresh_uuid`). The plausible failure: the filter refused as a value
 * outside Nova's predicate (`call:uuid`).
 */
describe("a case list filter that reads uuid()", () => {
	it.each([
		["hq-case-lists", 0, "string-length(uuid()) > 0"],
		["hq-case-lists", 0, "string-length(uuid(8)) = 8"],
		["hq-search", 0, "uuid() != ''"],
		["hq-search", 2, "uuid() != ''"],
		// The walked test of each case's own identifier, which keeps about half.
		["hq-case-lists", 0, "contains('0123456789ABCDEFGH', uuid(1))"],
	] as const)(
		"holds the filter of %s menu %i, %s, with no finding",
		async (base, index, filter) => {
			const reading = await readWithFilter(base, index, filter);
			expect(reading.kind).toBe("read");
			if (reading.kind !== "read") return;
			const uuid = reading.doc.moduleOrder[index];
			const menu = uuid === undefined ? undefined : reading.doc.modules[uuid];
			expect(JSON.stringify(menu?.caseListConfig?.filter)).toContain(
				'"fn":"uuid"',
			);
		},
		180_000,
	);
});

/**
 * `random()` and `uuid()` in a case list's calculated sort. Core works out
 * each entity's sort value once as the list loads
 * (`NodeEntityFactory.getEntity`, `sortText.evaluate`) and sorts by what it
 * drew (`EntitySorter`); both draws are new on each evaluation
 * (`XPathRandomFunc.evalBody`, `XPathUuidFunc.evalBody`), so Web Apps orders
 * the list afresh on each request (`EntityScreenHelper.initEntities`) and
 * Android on each load (the walks
 * `proof/formplayer/test_case_list_aggregates.py::test_web_apps_orders_a_list_by_a_fresh_random_draw_on_each_request`
 * and `proof/android/test_case_lists.py::test_android_orders_a_list_by_a_fresh_random_draw_on_each_load`).
 * The device reads the order on both standalone and inline Search results.
 * Treating the calculation as a server sort loses it on the way in.
 */
describe("a calculated sort that draws random() or uuid()", () => {
	const sortBy =
		(calculation: string) => (details: { short: Json; long: Json }) => {
			details.short.sort_elements = [
				{
					field: "",
					type: "plain",
					direction: "ascending",
					blanks: "first",
					display: { en: "" },
					sort_calculation: calculation,
					doc_type: "SortElement",
				},
			];
		};

	it.each([
		["hq-case-lists", 0, "random()"],
		["hq-case-lists", 0, "uuid()"],
		["hq-case-lists", 0, "uuid(4)"],
		["hq-search", 0, "random()"],
		["hq-search", 2, "uuid()"],
		["hq-search", 0, "uuid(4)"],
	] as const)(
		"holds the order of %s menu %i, %s, and prints it back",
		async (base, index, calculation) => {
			const reading = await readWithDetails(base, index, sortBy(calculation));
			if (reading.kind !== "read")
				throw new Error(
					`Expected the sort held, the reading was ${reading.kind}: ${JSON.stringify(
						reading.kind === "account"
							? reading.findings.map((one) => [one.code, one.detail])
							: reading,
					)}`,
				);
			const uuid = reading.doc.moduleOrder[index];
			const menu = uuid === undefined ? undefined : reading.doc.modules[uuid];
			expect(menu?.caseListConfig?.calculatedSorts).toEqual([
				expect.objectContaining({
					expression: expect.objectContaining({
						kind: "call",
						fn: calculation.slice(0, calculation.indexOf("(")),
					}),
				}),
			]);
			expect(publish(reading).modules[index]).toMatchObject({
				case_details: {
					short: {
						sort_elements: [{ field: "", sort_calculation: calculation }],
					},
				},
			});
		},
		180_000,
	);
});

/**
 * `sleep()` in a case list's filter and calculated sort. Core evaluates both
 * arguments, waits `FunctionUtils.toInt(ms).intValue()` milliseconds and
 * returns the second (`XPathSleepFunc.evalBody`), once for each case the
 * filter tests and once for each case's sort value; a negative wait throws
 * where it runs (`Thread.sleep`). The owner's ruling holds it as CommCare runs
 * it: the reading keeps the call, the publish prints it back as HQ holds it,
 * and Preview gives the value without waiting. The device orders Search
 * results as it orders a restored list. The previous reading refused the
 * filter as a value outside Nova's predicate (`call:sleep`) and the order as
 * a calculation without a typed value.
 */
describe("sleep() in a case list's filter and calculated sort", () => {
	const sortBy =
		(calculation: string) => (details: { short: Json; long: Json }) => {
			details.short.sort_elements = [
				{
					field: "",
					type: "plain",
					direction: "ascending",
					blanks: "first",
					display: { en: "" },
					sort_calculation: calculation,
					doc_type: "SortElement",
				},
			];
		};

	it.each([
		["hq-case-lists", 0, "sleep(0, true())"],
		["hq-case-lists", 0, "sleep(250, true())"],
		["hq-case-lists", 0, "sleep('', true())"],
		["hq-case-lists", 0, "sleep('soon', true())"],
		["hq-case-lists", 0, "sleep(-1, true())"],
		["hq-case-lists", 0, "sleep(5, random()) > 0.5"],
	] as const)(
		"holds the filter of %s menu %i, %s, and prints it back",
		async (base, index, filter) => {
			const reading = await readWithFilter(base, index, filter);
			if (reading.kind !== "read")
				throw new Error(
					`Expected the filter held, the reading was ${reading.kind}: ${JSON.stringify(
						reading.kind === "account"
							? reading.findings.map((one) => [one.code, one.detail])
							: reading,
					)}`,
				);
			const uuid = reading.doc.moduleOrder[index];
			const menu = uuid === undefined ? undefined : reading.doc.modules[uuid];
			expect(JSON.stringify(menu?.caseListConfig?.filter)).toContain(
				'"fn":"sleep"',
			);
			const published = publish(reading).modules[index] as unknown as {
				case_details: { short: { filter: unknown } };
			};
			expect(published.case_details.short.filter).toBe(filter);
		},
		180_000,
	);

	// A menu that searches with a condition of its own never sends the list
	// filter to HQ's case search, so the device's reading holds it there too.
	it.each([
		["hq-search", 0, "sleep(5, true())"],
		["hq-search", 2, "sleep(5, true())"],
	] as const)(
		"holds the filter of %s menu %i, %s",
		async (base, index, filter) => {
			const reading = await readWithFilter(base, index, filter);
			expect(reading.kind).toBe("read");
			if (reading.kind !== "read") return;
			const uuid = reading.doc.moduleOrder[index];
			const menu = uuid === undefined ? undefined : reading.doc.modules[uuid];
			expect(JSON.stringify(menu?.caseListConfig?.filter)).toContain(
				'"fn":"sleep"',
			);
		},
		180_000,
	);

	// A wait that is no number is read as Core's `FunctionUtils.toInt` reads
	// it, a wait of 0, in the order as in the filter.
	it.each([
		["hq-case-lists", 0, "sleep(1, 5)"],
		["hq-case-lists", 0, "sleep(0, 'a')"],
		["hq-case-lists", 0, "sleep('soon', case_name)"],
		["hq-search", 0, "sleep(1, 5)"],
		["hq-search", 2, "sleep(0, case_name)"],
	] as const)(
		"holds the order of %s menu %i, %s, and prints it back",
		async (base, index, calculation) => {
			const reading = await readWithDetails(base, index, sortBy(calculation));
			if (reading.kind !== "read")
				throw new Error(
					`Expected the sort held, the reading was ${reading.kind}: ${JSON.stringify(
						reading.kind === "account"
							? reading.findings.map((one) => [one.code, one.detail])
							: reading,
					)}`,
				);
			const uuid = reading.doc.moduleOrder[index];
			const menu = uuid === undefined ? undefined : reading.doc.modules[uuid];
			expect(menu?.caseListConfig?.calculatedSorts).toEqual([
				expect.objectContaining({
					expression: expect.objectContaining({ kind: "call", fn: "sleep" }),
				}),
			]);
			const published = publish(reading).modules[index] as unknown as {
				case_details: {
					short: { sort_elements: { sort_calculation?: string }[] };
				};
			};
			expect(
				published.case_details.short.sort_elements.map(
					(element) => element.sort_calculation,
				),
			).toContain(calculation);
		},
		180_000,
	);
});
