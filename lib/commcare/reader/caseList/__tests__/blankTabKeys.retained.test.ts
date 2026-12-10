/**
 * Detail tabs as CommCare HQ's Case Detail page saves them, over the
 * retained bases: every tab with a `relevant` of `""` where it has no
 * display condition, and a child-record tab with a `nodeset_filter` of `""`
 * where it has no row filter (`details/bootstrap5/column.js::serialize`,
 * `views/modules.py::edit_module_detail_screens` keeps both through
 * `DetailTab.wrap`).
 *
 * Contract: the reading holds each blank key as what HQ's build makes of it,
 * a tab shown on every case and a child tab listing every child of its type
 * (`suite_xml/sections/details.py`: `if tab.relevant`, and
 * `_get_detail_tab_nodeset`'s `if tab.nodeset_filter`), so the reading holds
 * no condition and no filter there, and a condition beside the blank key
 * still reads. The plausible failure: the blank key left unclaimed, so a
 * reading of any app whose case detail was saved with tabs stops
 * (`unrecognized` at `schema:DetailTab.relevant` or
 * `schema:DetailTab.nodeset_filter`).
 */
import { describe, expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import type { BlueprintDoc } from "@/lib/domain";
import { readForLane } from "@/proof/reader/laneReading";

type Json = Record<string, unknown>;
type App = { modules: Json[] };

async function readWith(base: string, change: (app: App) => void) {
	const input = laneInputOf(retainedBase(base));
	const body = input.source.body;
	if (body === undefined) throw new Error("The base holds its app source.");
	const app = JSON.parse(body) as App;
	change(app);
	const reading = await readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(app) },
	});
	if (reading.kind !== "read")
		throw new Error(
			`Expected the tabs held, the reading was ${reading.kind}: ${JSON.stringify(
				reading.kind === "account"
					? reading.findings.map((one) => [one.code, one.detail])
					: reading,
			)}`,
		);
	return reading;
}

function long(app: App, index: number): Json {
	const menu = app.modules[index];
	if (menu === undefined) throw new Error(`The base holds menu ${index}.`);
	return (menu.case_details as { long: Json }).long;
}

function tabsOf(doc: BlueprintDoc, index: number) {
	const uuid = doc.moduleOrder[index];
	return uuid === undefined
		? undefined
		: doc.modules[uuid]?.caseListConfig?.detailTabs;
}

/** A tab as the Case Detail page serializes one (`column.js::serialize`). */
function pageTab(fields: Json): Json {
	return {
		doc_type: "DetailTab",
		isTab: true,
		relevant: "",
		has_nodeset: false,
		...fields,
	};
}

describe("detail tabs saved by HQ's Case Detail page", () => {
	it("holds two tabs with blank display conditions as tabs shown on every case", async () => {
		const reading = await readWith("hq-case-lists", (app) => {
			long(app, 0).tabs = [
				pageTab({ header: { en: "Patient" }, starting_index: 0 }),
				pageTab({ header: { en: "More" }, starting_index: 3 }),
			];
		});
		const tabs = tabsOf(reading.doc, 0);
		expect(tabs?.map((tab) => tab.title)).toEqual(["Patient", "More"]);
		expect(tabs?.map((tab) => tab.displayCondition)).toEqual([
			undefined,
			undefined,
		]);
	}, 180_000);

	it("holds a blank display condition beside a tab with a condition", async () => {
		const reading = await readWith("hq-case-lists", (app) => {
			long(app, 0).tabs = [
				pageTab({ header: { en: "Patient" }, starting_index: 0 }),
				pageTab({
					header: { en: "More" },
					starting_index: 3,
					relevant: "visits > 1",
				}),
			];
		});
		const tabs = tabsOf(reading.doc, 0);
		expect(tabs?.[0]?.displayCondition).toBeUndefined();
		expect(tabs?.[1]?.displayCondition?.kind).toBe("gt");
	}, 180_000);

	it.each([
		["with no display condition", ""],
		["with a display condition", "name != ''"],
	] as const)(
		"holds a child-record tab with a blank row filter %s as every child of its type",
		async (_shape, relevant) => {
			const reading = await readWith("hq-case-management", (app) => {
				// Households' detail with a Members tab over the household's member
				// children, which its registration adds.
				const detail = long(app, 0);
				detail.columns = [
					{
						doc_type: "DetailColumn",
						model: "case",
						field: "name",
						format: "plain",
						header: { en: "Household" },
					},
					{
						doc_type: "DetailColumn",
						model: "case",
						field: "name",
						format: "plain",
						header: { en: "Member" },
					},
				];
				detail.tabs = [
					pageTab({ header: { en: "Household" }, starting_index: 0 }),
					pageTab({
						header: { en: "Members" },
						starting_index: 1,
						relevant,
						has_nodeset: true,
						nodeset: "",
						nodeset_case_type: "member",
						nodeset_filter: "",
					}),
				];
			});
			const members = tabsOf(reading.doc, 0)?.[1];
			expect(members?.rowSource).toEqual({
				kind: "children",
				caseType: "member",
			});
			expect(members?.displayCondition === undefined).toBe(relevant === "");
		},
		180_000,
	);
});
