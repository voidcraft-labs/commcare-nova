import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { proseText, tileCell } from "@/lib/domain";

/**
 * The grouped root menu's shapes, each the boundary of one fact:
 *
 * - `one-form`: the root holds one follow-up alone.
 * - `two-forms`: a registration after the follow-up.
 * - `registration-first`: the registration before the follow-up.
 * - `survey-beside`: a survey after the follow-up.
 * - `case-list-root`: the follow-up beside the root's case list entry.
 * - `same-type-child`: `two-forms`, its submenu of the root's own case type.
 * - `survey-child`: `two-forms`, its submenu a survey menu with no case type.
 * - `survey-first`: a survey before the follow-up.
 * - `shown-above`: `one-form`, its submenu showing its form in the root's
 *   screen (`formsInMenuAbove`).
 * - `shown-above-survey`: `shown-above`, its submenu a survey menu.
 * - `several-one-form`: `one-form`, the root's list choosing several cases.
 * - `several-two-forms`: `two-forms`, the root's list choosing several cases.
 */
export const groupedRootChildScenarios = [
	"one-form",
	"two-forms",
	"registration-first",
	"survey-beside",
	"case-list-root",
	"same-type-child",
	"survey-child",
	"survey-first",
	"shown-above",
	"shown-above-survey",
	"several-one-form",
	"several-two-forms",
] as const;
export type GroupedRootChildScenario =
	(typeof groupedRootChildScenarios)[number];

/** The scenarios Nova's gate refuses
 *  (`NESTED_MENU_GROUPED_ROOT_CASE_NOT_CHOSEN`): the submenu reads the root's
 *  chosen case, which no menu on the way asks for. */
export const groupedRootChildRefused: ReadonlySet<GroupedRootChildScenario> =
	new Set([
		"two-forms",
		"survey-beside",
		"survey-child",
		"shown-above",
		"shown-above-survey",
		"several-two-forms",
	]);

/** The scenarios whose submenu shows its forms in the root's screen. */
const shownAbove: ReadonlySet<GroupedRootChildScenario> = new Set([
	"shown-above",
	"shown-above-survey",
]);

/** The scenarios whose root list chooses several cases. */
const several: ReadonlySet<GroupedRootChildScenario> = new Set([
	"several-one-form",
	"several-two-forms",
]);

const followUp = {
	name: "Record visit",
	type: "followup" as const,
	fields: [f({ kind: "text", id: "notes", label: proseText("Notes") })],
};
const registration = {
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
};
const survey = {
	name: "Quick note",
	type: "survey" as const,
	fields: [f({ kind: "text", id: "note", label: proseText("Note") })],
};

function rootForms(scenario: GroupedRootChildScenario) {
	switch (scenario) {
		case "one-form":
		case "case-list-root":
		case "shown-above":
		case "shown-above-survey":
		case "several-one-form":
			return [followUp];
		case "survey-first":
			return [survey, followUp];
		case "registration-first":
			return [registration, followUp];
		case "survey-beside":
			return [followUp, survey];
		case "two-forms":
		case "same-type-child":
		case "survey-child":
		case "several-two-forms":
			return [followUp, registration];
	}
}

function childModule(scenario: GroupedRootChildScenario) {
	switch (scenario) {
		case "same-type-child":
			return {
				name: "Visit checks",
				caseType: "visit",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Check visit",
						type: "followup" as const,
						fields: [
							f({ kind: "text", id: "check", label: proseText("Check") }),
						],
					},
				],
			};
		case "survey-child":
		case "shown-above-survey":
			return {
				name: "Tools",
				forms: [
					{
						name: "Tool note",
						type: "survey" as const,
						fields: [f({ kind: "text", id: "tool", label: proseText("Tool") })],
					},
				],
			};
		default:
			return {
				name: "Households",
				caseType: "household",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Check household",
						type: "followup" as const,
						fields: [
							f({ kind: "text", id: "remark", label: proseText("Remark") }),
						],
					},
				],
			};
	}
}

/**
 * A visit menu whose tiles are grouped by the visit's parent, with a menu
 * placed under it. The submenu's entries carry the root's computed
 * `case_id_parent_ids` where the root's first form chooses a visit (HQ's
 * `EntriesHelper.add_parent_datums` and Nova's
 * `formLinkProjection.ts::alignWithRootMenu` alike), which reads the root's
 * chosen visit. Where every entry of the root asks for that visit first, the
 * root menu asks for it before it lists anything; where a form of the root
 * asks for nothing first, it asks for nothing.
 */
export function groupedRootChildFixture(scenario: GroupedRootChildScenario) {
	const visits = caseListConfig([{ field: "case_name", header: "Name" }]);
	visits.columns = visits.columns.map((column) => ({
		...column,
		tile: tileCell(0, 0, 12, 1),
	}));
	visits.tile = { grouping: { identifier: "parent", headerRows: 1 } };
	if (several.has(scenario))
		visits.selection = { kind: "multiple", maximum: 10 };
	const built = buildDoc({
		appName: `Grouped root child ${scenario}`,
		modules: [
			{
				name: "Visits",
				caseType: "visit",
				caseListConfig: visits,
				...(scenario === "case-list-root" && { caseListMenuItem: {} }),
				forms: rootForms(scenario),
			},
			childModule(scenario),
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
	const [root, child] = built.moduleOrder;
	return editDoc(built, (doc) => {
		doc.modules[child].parentModuleUuid = root;
		if (shownAbove.has(scenario)) doc.modules[child].formsInMenuAbove = true;
	});
}
