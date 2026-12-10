/**
 * A Search answer read (`search-input:results`) on a menu whose search is not
 * inline, in each kind of slot, over the retained `hq-search` base.
 *
 * Contract: a slot CommCare HQ copies into the search results details (a
 * column, a sort, a detail tab's condition or nodeset filter) reads under the
 * results-detail entry; the case list filter, the search button's condition
 * and the form context line, which CommCare reads before a search has loaded
 * the answers and where both workers stop, read under that refusal; a menu's
 * display condition and badge, which both workers read as they list the
 * app's menus and stop at, read under the menu refusal
 * (`proof/webapps/test_search.py`, `proof/android/test_case_lists.py`). A
 * read no walk decided (a menu with no search of its own) stays under the
 * results-detail entry. Each read is named once: the slot's own finding of the
 * unknown instance folds into the read's entry, whether that entry refuses
 * the read or does not hold it yet (`expressions/index.ts::withRefusingInstanceUse`).
 * In the case list filter of a menu whose search is not inline, Nova's print
 * substitutes the read's unanswered reading, so the filter levels at no print
 * of the source: that finding is the read's too, while the same filter with a
 * value in place of the read reads clean.
 * The plausible failures: a slot outside the search
 * details reported as a read of the results detail, which says the workers
 * run it there, and a slot HQ copies into the results detail (a tab's
 * nodeset filter, which the reader holds as the case list filter's slot)
 * refused as a read before a search.
 */
import { describe, expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { readForLane } from "@/proof/reader/laneReading";

const READ = "instance('search-input:results')/input/field[@name = 'village']";
const DETAIL =
	"expressions-and-data/search-input-results-read-in-the-search-results-detail";
const BEFORE =
	"expressions-and-data/search-input-results-read-before-a-search-loads-it";
const MENU =
	"expressions-and-data/search-input-results-read-in-a-menu-s-display-condition-or-badge";

/** A long-detail tab beside the long detail's one column. */
function tab(fields: Record<string, unknown>) {
	return {
		doc_type: "DetailTab",
		header: { en: "Tab" },
		starting_index: 0,
		has_nodeset: false,
		nodeset: "",
		nodeset_case_type: "",
		nodeset_filter: "",
		relevant: "",
		...fields,
	};
}

type AppJson = {
	modules: Array<
		{
			case_details: {
				short: Record<string, unknown>;
				long: Record<string, unknown>;
			};
			search_config: Record<string, unknown>;
		} & Record<string, unknown>
	>;
};

/** The base's reading with its first menu (Clients, a search that is not
 *  inline) changed by `change`. */
async function readWith(change: (app: AppJson) => void) {
	const input = laneInputOf(retainedBase("hq-search"));
	const body = input.source.body;
	if (body === undefined) throw new Error("The base holds its app source.");
	const app = JSON.parse(body) as AppJson;
	expect(app.modules[0]?.search_config.inline_search).toBe(false);
	change(app);
	const reading = await readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(app) },
	});
	if (reading.kind !== "account")
		throw new Error(`Expected findings, the reading was ${reading.kind}.`);
	return reading.findings.map((finding) => finding.code);
}

describe("a Search answer read outside an inline search", () => {
	it("reads the same case list filter with a value in place of the read clean", async () => {
		const input = laneInputOf(retainedBase("hq-search"));
		const body = input.source.body;
		if (body === undefined) throw new Error("The base holds its app source.");
		const app = JSON.parse(body) as AppJson;
		app.modules[0].case_details.short.filter = "village = 'north'";
		const reading = await readForLane({
			...input,
			source: { ...input.source, body: JSON.stringify(app) },
		});
		expect(reading.kind).toBe("read");
	}, 180_000);

	// The fold is decided by cause: the read beside a date-and-time
	// comparison the filter holds alone (whose print reaches a rewrite of its
	// own) is still one finding, and the read beside an ordering the filter
	// does not hold keeps that ordering's finding beside the read's.
	const MOMENT = "now() > '2020-01-01T00:00:00.000Z'";
	it("reads the filter's date-and-time comparison alone clean", async () => {
		const input = laneInputOf(retainedBase("hq-search"));
		const body = input.source.body;
		if (body === undefined) throw new Error("The base holds its app source.");
		const app = JSON.parse(body) as AppJson;
		app.modules[0].case_details.short.filter = `village = 'north' and ${MOMENT}`;
		const reading = await readForLane({
			...input,
			source: { ...input.source, body: JSON.stringify(app) },
		});
		expect(reading.kind).toBe("read");
	}, 180_000);

	it("names the read once beside a date-and-time comparison the filter holds", async () => {
		const codes = await readWith((app) => {
			app.modules[0].case_details.short.filter = `village = ${READ} and ${MOMENT}`;
		});
		expect(codes).toEqual([BEFORE]);
	}, 180_000);

	it("keeps an ordering the filter does not hold beside the read", async () => {
		const codes = await readWith((app) => {
			app.modules[0].case_details.short.filter = `village = ${READ} and now() > 20000`;
		});
		expect([...codes].sort()).toEqual(
			[
				BEFORE,
				"menus-and-case-lists/detail-filter-value-outside-predicate",
			].sort(),
		);
	}, 180_000);

	it.each([
		[
			"a calculated sort",
			(app: AppJson) => {
				app.modules[0].case_details.short.sort_elements = [
					{
						field: "",
						type: "plain",
						direction: "ascending",
						blanks: "first",
						display: { en: "" },
						sort_calculation: `if(village = ${READ}, 0, 1)`,
						doc_type: "SortElement",
					},
				];
			},
			DETAIL,
			true,
		],
		[
			"a long-detail tab's display condition",
			(app: AppJson) => {
				app.modules[0].case_details.long.tabs = [
					tab({ relevant: `count(${READ}) > 0` }),
				];
			},
			DETAIL,
			true,
		],
		[
			"a nodeset tab's filter, in tabs Nova reads only for their uses",
			(app: AppJson) => {
				// A tab starting below the long detail's column: HQ's build
				// writes the column above the tabs, which Nova refuses, and the
				// reader still reads the tab's filter as the case list filter's
				// slot (`details.ts::registerTabFilter`).
				app.modules[0].case_details.long.tabs = [
					tab({
						starting_index: 1,
						has_nodeset: true,
						nodeset_case_type: "client",
						nodeset_filter: `village = ${READ}`,
					}),
				];
			},
			DETAIL,
			false,
		],
		[
			"the case list filter",
			(app: AppJson) => {
				app.modules[0].case_details.short.filter = `village = ${READ}`;
			},
			BEFORE,
			true,
		],
		[
			"the case list filter of a menu that offers no search",
			(app: AppJson) => {
				// Active clients, with its default search taken out: HQ offers a
				// search only where one has a field or a default
				// (`util.py::module_offers_search`).
				const menu = app.modules[1];
				expect(menu.search_config.properties ?? []).toEqual([]);
				menu.search_config.default_properties = [];
				menu.case_details.short.filter = `village = ${READ}`;
			},
			DETAIL,
			true,
		],
		[
			"the search button's condition",
			(app: AppJson) => {
				app.modules[0].search_config.search_button_display_condition = `count(${READ}) = 0`;
			},
			BEFORE,
			true,
		],
		[
			"the form context line",
			(app: AppJson) => {
				Object.assign(app.modules[0].case_details.short, {
					persist_case_context: true,
					persistent_case_context_xml: `concat(name, count(${READ}))`,
				});
			},
			BEFORE,
			true,
		],
		[
			"the menu's display condition",
			(app: AppJson) => {
				app.modules[0].module_filter = `count(${READ}) = 0`;
			},
			MENU,
			true,
		],
		[
			"the menu's badge",
			(app: AppJson) => {
				app.modules[0].custom_icons = [
					{
						doc_type: "CustomIcon",
						form: "badge",
						text: {},
						xpath: `count(${READ})`,
					},
				];
			},
			MENU,
			true,
		],
	] as const)(
		"reads %s under its own entry, once",
		async (_slot, change, entry, alone) => {
			const codes = await readWith(change);
			expect(codes.filter((code) => code === entry)).toHaveLength(1);
			for (const other of [DETAIL, BEFORE, MENU])
				if (other !== entry) expect(codes).not.toContain(other);
			// The read's own entry, a refusal or a read Nova does not hold yet,
			// owns the slot's own finding of the unknown instance, so the
			// review names the cause once.
			if (alone) expect(codes).toEqual([entry]);
		},
		180_000,
	);
});
