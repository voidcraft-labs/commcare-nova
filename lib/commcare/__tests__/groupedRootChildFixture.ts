import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { proseText, tileCell } from "@/lib/domain";

/** How many forms the grouped root menu holds: one follow-up alone, or a
 * follow-up beside a registration. */
export const groupedRootChildScenarios = ["one-form", "two-forms"] as const;
export type GroupedRootChildScenario =
	(typeof groupedRootChildScenarios)[number];

/**
 * A visit menu whose tiles are grouped by the visit's parent, with a
 * household menu placed under it. The household menu's form carries the
 * root's computed `case_id_parent_ids` (HQ's `EntriesHelper.add_parent_datums`
 * and Nova's `formLinkProjection.ts::alignWithRootMenu` alike), which reads
 * the root's chosen visit. Where the root holds one follow-up alone, the root
 * menu asks for that visit before it lists anything; where it also holds a
 * registration, it asks for nothing.
 */
export function groupedRootChildFixture(scenario: GroupedRootChildScenario) {
	const visits = caseListConfig([{ field: "case_name", header: "Name" }]);
	visits.columns = visits.columns.map((column) => ({
		...column,
		tile: tileCell(0, 0, 12, 1),
	}));
	visits.tile = { grouping: { identifier: "parent", headerRows: 1 } };
	const doc = buildDoc({
		appName: `Grouped root child ${scenario}`,
		modules: [
			{
				name: "Visits",
				caseType: "visit",
				caseListConfig: visits,
				forms: [
					{
						name: "Record visit",
						type: "followup",
						fields: [
							f({ kind: "text", id: "notes", label: proseText("Notes") }),
						],
					},
					...(scenario === "two-forms"
						? [
								{
									name: "New visit",
									type: "registration" as const,
									fields: [
										f({
											kind: "text",
											id: "name",
											label: proseText("Name"),
											caseWrite: { caseType: "visit", property: "case_name" },
										}),
									],
								},
							]
						: []),
				],
			},
			{
				name: "Households",
				caseType: "household",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Check household",
						type: "followup",
						fields: [
							f({ kind: "text", id: "remark", label: proseText("Remark") }),
						],
					},
				],
			},
		],
		caseTypes: [
			{
				name: "visit",
				parent_type: "household",
				properties: [
					{ name: "case_name", label: proseText("Name"), data_type: "text" },
				],
			},
			{
				name: "household",
				properties: [
					{ name: "case_name", label: proseText("Name"), data_type: "text" },
				],
			},
		],
	});
	const [root, child] = doc.moduleOrder;
	doc.modules[child].parentModuleUuid = root;
	return doc;
}
