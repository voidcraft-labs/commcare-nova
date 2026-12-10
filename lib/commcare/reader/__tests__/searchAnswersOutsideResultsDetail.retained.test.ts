/**
 * A Search answer read (`search-input:results`) on a menu whose search is not
 * inline, in each kind of slot, over the retained `hq-search` base.
 *
 * Contract: a slot CommCare HQ copies into the search results details (a
 * column, a sort) reads under the results-detail entry; the case list filter,
 * the search button's condition and the form context line, which CommCare
 * reads before a search has loaded the answers and where both workers stop
 * (`proof/webapps/test_search.py`, `proof/android/test_case_lists.py`), read
 * under the refusal; a menu's display condition and badge, which Android
 * reads as no answers, read under the not-yet entry. The plausible failure:
 * a slot outside the search details reported as a read of the results
 * detail, which says the workers run it there.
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
		],
		[
			"the case list filter",
			(app: AppJson) => {
				app.modules[0].case_details.short.filter = `village = ${READ}`;
			},
			BEFORE,
		],
		[
			"the search button's condition",
			(app: AppJson) => {
				app.modules[0].search_config.search_button_display_condition = `count(${READ}) = 0`;
			},
			BEFORE,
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
		],
		[
			"the menu's display condition",
			(app: AppJson) => {
				app.modules[0].module_filter = `count(${READ}) = 0`;
			},
			MENU,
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
		],
	] as const)(
		"reads %s under its own entry, once",
		async (_slot, change, entry) => {
			const codes = await readWith(change);
			expect(codes.filter((code) => code === entry)).toHaveLength(1);
			for (const other of [DETAIL, BEFORE, MENU])
				if (other !== entry) expect(codes).not.toContain(other);
		},
		180_000,
	);
});
