import { expect, it } from "vitest";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { simpleSearchInputDef } from "@/lib/domain/modules";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "../../index";
import { uuid } from "./fixtures";
import type { AppJson } from "./listReading";

const rows = "instance('search-input:results:inline')/input/field";
const village = `${rows}[@name = 'village']`;
const guarded = `if(count(${rows}) > 0, ${village}, '')`;
const withName = (field: string) => `concat(case_name, ' / ', ${field})`;

function searchList() {
	const list = caseListConfig([{ field: "case_name", header: "Name" }]);
	list.searchInputs.push(
		simpleSearchInputDef(uuid(1), "village", "Village", "text", "village"),
	);
	const doc = buildDoc({
		caseTypes: [
			{
				name: "client",
				properties: [{ name: "village", label: "Village", data_type: "text" }],
			},
		],
		modules: [
			{
				name: "Clients",
				caseType: "client",
				caseListConfig: list,
				caseSearchConfig: { formsReadSearch: true },
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [{ id: "note", kind: "text" }],
					},
				],
			},
		],
	});
	return exportedBody(doc, {
		root: { cloudcare_enabled: true },
	}) as AppJson;
}

async function readAnswers(
	first: string,
	second: string,
	sorts: readonly number[],
	namedTile = false,
) {
	const body = searchList();
	const { short } = body.modules[0].case_details;
	for (const [index, field] of [first, second].entries())
		short.columns.push({
			...short.columns[0],
			field,
			header: { en: index === 0 ? "Search" : "Selected village" },
			useXpathExpression: true,
		});
	if (namedTile) {
		short.case_tile_template = "icon_text_grid";
		const cells = [
			"top_left",
			"top_right",
			"middle_left",
			"middle_right",
			"bottom_left",
		];
		short.columns = cells
			.flatMap((cell) => [`${cell}_image`, `${cell}_text`])
			.map((slot, index) => ({
				...(short.columns[index] ?? short.columns[0]),
				case_tile_field: slot,
			}));
	}
	short.sort_elements = sorts.map((position) => ({
		field: `_cc_calculated_${position}`,
		type: "plain",
		direction: "ascending",
		blanks: "first",
		display: { en: "" },
		sort_calculation: "",
	}));
	const result = readHqApp(
		await inputFor(body, { recordDialect: recordDialectRoundTrip }),
	);
	expect(result.defects).toEqual([]);
	return result;
}

it.each([
	["the sorted answer", guarded, village, [2]],
	["the earlier answer", village, guarded, [2]],
	["an answer with a case name", withName(guarded), withName(village), [2]],
	["one of two sort rules", guarded, village, [2, 1]],
] as const)(
	"stops if guarding %s moves or replaces the sort in Web Apps",
	async (_, first, second, sorts) => {
		const result = await readAnswers(first, second, sorts);
		expect(result).toMatchObject({
			kind: "account",
			findings: [
				{
					code: "menus-and-case-lists/usexpathexpression-field-xpath-outside-valueexpression",
					place: { kind: "case-list" },
					detail: { reason: "search-answer-sort-placement" },
				},
			],
		});
	},
);

it.each([
	["already share the first header", village, village, 2],
	["join after the sorted header", village, guarded, 1],
] as const)("keeps answers that %s", async (_, first, second, position) => {
	const result = await readAnswers(first, second, [position]);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const { short } = (exportedBody(result.draft.doc) as AppJson).modules[0]
		.case_details;
	expect(short.columns.slice(1).map(({ field }) => field)).toEqual([
		guarded,
		guarded,
	]);
	expect(short.sort_elements.map(({ field }) => field)).toEqual([
		`_cc_calculated_${position}`,
	]);
});

it("keeps the default sort on an invisible first answer", async () => {
	const body = searchList();
	const { short } = body.modules[0].case_details;
	short.columns.unshift({
		...short.columns[0],
		field: guarded,
		format: "invisible",
		header: { en: "Village" },
		useXpathExpression: true,
	});
	short.sort_elements = [];
	const result = readHqApp(
		await inputFor(body, { recordDialect: recordDialectRoundTrip }),
	);
	expect(result.defects).toEqual([]);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const back = (exportedBody(result.draft.doc) as AppJson).modules[0]
		.case_details.short;
	expect(back.columns[0]).toMatchObject({
		format: "invisible",
		field: guarded,
	});
	expect(back.sort_elements).toMatchObject([
		{ field: "_cc_calculated_0", direction: "ascending" },
	]);
});

it("keeps the sort a named tile already shadows and the order of repeated keys", async () => {
	const result = await readAnswers(guarded, guarded, [1, 2, 1], true);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const { short } = (exportedBody(result.draft.doc) as AppJson).modules[0]
		.case_details;
	expect(short.sort_elements.map(({ field }) => field)).toEqual([
		"_cc_calculated_1",
		"_cc_calculated_2",
		"_cc_calculated_1",
	]);
});
