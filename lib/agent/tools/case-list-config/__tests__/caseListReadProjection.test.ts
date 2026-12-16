import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { summarizeBlueprint } from "@/lib/agent/summarizeBlueprint";
import { type BlueprintDocShape, plainColumn, tileCell } from "@/lib/domain";
import { expectAdmittedDoc } from "../../../__tests__/admittedFixture";
import { getModuleTool } from "../../getModule";
import {
	FIELD_A,
	FORM_A,
	MOD_A,
	makeCaseListDoc,
	makeCaseListFixture,
} from "./fixtures";

const A = testUuid("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
const B = testUuid("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
const C = testUuid("cccccccc-cccc-cccc-cccc-cccccccccccc");

function independentlyArrangedDoc(): BlueprintDocShape {
	const doc = makeCaseListDoc();
	return {
		...doc,
		modules: {
			...doc.modules,
			[MOD_A]: {
				...doc.modules[MOD_A],
				caseListConfig: {
					columns: [
						plainColumn(A, "case_name", "Patient", {}),
						plainColumn(B, "phone", "Phone", {
							visibleInDetail: false,
						}),
						plainColumn(C, "dob", "Date of birth", {
							visibleInList: false,
						}),
					],
					// Two independent arrangements over one set: Results shows
					// Phone above Patient, Details shows Patient above Date of
					// birth. Every column is a member of BOTH sequences —
					// visibility is what decides which of them draws.
					listColumnOrder: [B, A, C],
					detailColumnOrder: [A, C, B],
					searchInputs: [],
				},
			},
		},
	};
}

describe("case-list read projections", () => {
	it("returns the tab field groups the editing tool accepts and reports the independent Details positions", async () => {
		const doc = independentlyArrangedDoc();
		const config = doc.modules[MOD_A].caseListConfig;
		if (!config) throw new Error("The fixture menu has no case list.");
		const overview = testUuid("overview-tab"),
			history = testUuid("history-tab");
		config.detailTabs = [
			{ uuid: overview, title: "Overview", startColumnUuid: A },
			{ uuid: history, title: "History", startColumnUuid: C },
		];
		config.detailTile = {
			cells: { [A]: tileCell(0, 0, 12, 1), [C]: tileCell(0, 1, 12, 1) },
		};
		const h = makeCaseListFixture(doc);
		const result = await h.runTool(getModuleTool, { moduleUuid: MOD_A });
		if ("error" in result.data) throw Error(result.data.error);
		expect(result.data.detail_tabs).toEqual([
			{ tabUuid: overview, title: "Overview", columnUuids: [A] },
			{ tabUuid: history, title: "History", columnUuids: [C] },
		]);
		const text = summarizeBlueprint(expectAdmittedDoc(doc));
		expect(text).toContain("tab History");
		expect(text).toContain(" @ 0,1 12x1");
	});

	it("reports bounded multiple selection on both model-facing reads", async () => {
		const base = makeCaseListDoc();
		base.forms[FORM_A] = { ...base.forms[FORM_A], type: "followup" };
		const field = base.fields[FIELD_A];
		if ("caseWrite" in field) delete field.caseWrite;
		const config = base.modules[MOD_A]?.caseListConfig;
		if (config === undefined) throw new Error("fixture config missing");
		const doc = {
			...base,
			// Choosing several cases runs in Web Apps alone.
			appSettings: { ...base.appSettings, runsOnlyOn: "web-apps" as const },
			modules: {
				...base.modules,
				[MOD_A]: {
					...base.modules[MOD_A],
					caseListConfig: {
						...config,
						selection: { kind: "multiple" as const, maximum: 12 },
					},
				},
			},
		};

		const h = makeCaseListFixture(doc);
		const result = await h.runTool(getModuleTool, { moduleUuid: MOD_A });
		if ("error" in result.data) throw new Error(result.data.error);
		expect(result.data.case_list_config?.selection).toEqual({
			kind: "multiple",
			maximum: 12,
		});
		expect(summarizeBlueprint(expectAdmittedDoc(doc))).toContain(
			"selection: workers choose up to 12 cases before continuing",
		);
	});

	it("getModule exposes the exact independent visible screen sequences", async () => {
		const h = makeCaseListFixture(independentlyArrangedDoc());
		const result = await h.runTool(getModuleTool, { moduleUuid: MOD_A });
		if ("error" in result.data) throw new Error(result.data.error);

		expect(result.data.results_column_order).toEqual([B, A]);
		expect(result.data.details_column_order).toEqual([A, C]);
	});

	it("summary preserves dormant definitions separately from screen compositions", () => {
		const base = independentlyArrangedDoc();
		const dormant = plainColumn(
			testUuid("dddddddd-dddd-dddd-dddd-dddddddddddd"),
			"external_id",
			"External ID",
			{ visibleInList: false, visibleInDetail: false },
		);
		const config = base.modules[MOD_A]?.caseListConfig;
		if (config === undefined) throw new Error("fixture config missing");
		const doc = {
			...base,
			modules: {
				...base.modules,
				[MOD_A]: {
					...base.modules[MOD_A],
					caseListConfig: {
						...config,
						columns: [...config.columns, dormant],
						listColumnOrder: [...config.listColumnOrder, dormant.uuid],
						detailColumnOrder: [...config.detailColumnOrder, dormant.uuid],
					},
				},
			},
		};
		const summary = summarizeBlueprint(expectAdmittedDoc(doc));
		const results = summary.indexOf("      results:");
		const details = summary.indexOf("      details:");
		const saved = summary.indexOf(
			"      saved_off_screen (the list's search matches these):",
		);

		expect(results).toBeGreaterThan(-1);
		expect(details).toBeGreaterThan(results);
		expect(saved).toBeGreaterThan(details);
		expect(summary.slice(results, details)).toMatch(/Phone[\s\S]*Patient/);
		expect(summary.slice(details, saved)).toMatch(
			/Patient[\s\S]*Date of birth/,
		);
		expect(summary.slice(saved)).toContain(String(dormant.uuid));
		expect(summary.slice(saved)).toContain("External ID");
		expect(summary).not.toContain("[list:");
		expect(summary).not.toContain("      columns:");
	});

	it("both read surfaces carry the tile layout and every placement", async () => {
		// Rearranging a tile means knowing every OTHER cell — two may never
		// overlap — so a read that showed the layout without the placements
		// would force a guess. The summary is the edit turn's only read.
		const base = independentlyArrangedDoc();
		const doc = {
			...base,
			modules: {
				...base.modules,
				[MOD_A]: {
					...base.modules[MOD_A],
					caseListConfig: {
						searchInputs: [],
						columns: [
							plainColumn(A, "case_name", "Patient", {
								tile: tileCell(0, 0, 12, 1, { fontSize: "large" }),
							}),
							plainColumn(B, "phone", "Phone", {
								visibleInDetail: false,
								tile: tileCell(0, 1, 6, 2),
							}),
						],
						listColumnOrder: [A, B],
						detailColumnOrder: [A, B],
						tile: { persistOnForms: true as const },
					},
				},
			},
		};

		const h = makeCaseListFixture(doc);
		const result = await h.runTool(getModuleTool, { moduleUuid: MOD_A });
		if ("error" in result.data) throw new Error(result.data.error);
		expect(result.data.case_list_config?.tile).toEqual({
			persistOnForms: true,
		});
		expect(
			result.data.case_list_config?.columns.map((column) => column.tile),
		).toEqual([
			{
				x: 0,
				y: 0,
				width: 12,
				height: 1,
				horizontalAlign: "left",
				verticalAlign: "top",
				fontSize: "large",
			},
			{
				x: 0,
				y: 1,
				width: 6,
				height: 2,
				horizontalAlign: "left",
				verticalAlign: "top",
				fontSize: "medium",
			},
		]);

		const summary = summarizeBlueprint(expectAdmittedDoc(doc));
		expect(summary).toContain(
			"layout: tile (kept on screen once its case is chosen)",
		);
		// Every cell states its alignment and size, so the three follow the
		// rectangle.
		expect(summary).toContain("@ 0,0 12x1 left top large");
		expect(summary).toContain("@ 0,1 6x2 left top medium");
	});

	it("projects grouping metadata and its worker-facing explanation", async () => {
		// Grouping changes what a placement MEANS: a cell in the header band is
		// drawn once per group, from the group's first case. A read surface
		// that showed the cells without it would have the model rearranging a
		// tile whose shape it does not know — and the two consequences it
		// cannot infer from the layout are what it has to tell the user.
		const base = independentlyArrangedDoc();
		const doc = {
			...base,
			modules: {
				...base.modules,
				[MOD_A]: {
					...base.modules[MOD_A],
					caseListConfig: {
						searchInputs: [],
						columns: [
							plainColumn(A, "case_name", "Patient", {
								tile: tileCell(0, 0, 12, 1),
							}),
							plainColumn(B, "phone", "Phone", {
								tile: tileCell(0, 1, 12, 1),
							}),
						],
						listColumnOrder: [A, B],
						detailColumnOrder: [A, B],
						tile: {
							grouping: { identifier: "parent", headerRows: 1 },
						},
					},
				},
			},
		};

		const h = makeCaseListFixture(doc);
		const result = await h.runTool(getModuleTool, { moduleUuid: MOD_A });
		if ("error" in result.data) throw new Error(result.data.error);
		expect(result.data.case_list_config?.tile).toEqual({
			grouping: { identifier: "parent", headerRows: 1 },
		});

		const summary = summarizeBlueprint(expectAdmittedDoc(doc));
		expect(summary).toContain("grouped_by: parent connection");
		expect(summary).toContain("top row is the group heading");
		expect(summary).toContain("choosing a group opens that first case");
		expect(summary).toContain("cases with no parent connection are one group");
	});

	it("reports a placement only where the tile actually draws it", () => {
		// The SA reasons about overlap from this text: two cells may never share
		// a square, so a placement reported for a column the tile does NOT draw
		// makes the model route around an obstacle that is not on the grid, and
		// refuse its own next layout for a collision that cannot happen. Three
		// ways a stored cell goes undrawn, and none of them may be reported.
		const base = independentlyArrangedDoc();
		const withCells = (tile: { persistOnForms: true } | undefined) => ({
			...base,
			modules: {
				...base.modules,
				[MOD_A]: {
					...base.modules[MOD_A],
					caseListConfig: {
						searchInputs: [],
						columns: [
							plainColumn(A, "case_name", "Patient", {
								tile: tileCell(0, 0, 4, 1),
							}),
							// Hidden from both screens but still ordering the list: it
							// rides as a sort row with no stored column and holds no
							// square.
							plainColumn(B, "phone", "Phone", {
								visibleInList: false,
								visibleInDetail: false,
								sort: { direction: "asc" as const, priority: 0 },
								tile: tileCell(4, 0, 8, 2),
							}),
						],
						// Every column is a member of BOTH sequences whatever its
						// visibility — that is what lets a hidden one keep its place.
						listColumnOrder: [A, B],
						detailColumnOrder: [A, B],
						...(tile === undefined ? {} : { tile }),
					},
				},
			},
		});

		const tiled = summarizeBlueprint(
			expectAdmittedDoc(withCells({ persistOnForms: true })),
		);
		// The drawn cell is reported in full.
		expect(tiled).toContain("@ 0,0 4x1");
		// The hidden carrier's retained cell is not.
		expect(tiled).not.toContain("@ 4,0 8x2");

		// Details is never a tile — long-detail tiles are out of scope — so no
		// placement is reported there even though the column carries one.
		const detailsBlock = tiled.slice(tiled.indexOf("details:"));
		expect(detailsBlock).not.toContain(" @ ");

		// Switching the layout off keeps every cell on the document, so the
		// author gets their drawing back — but nothing draws, so nothing is
		// reported.
		const untiled = summarizeBlueprint(expectAdmittedDoc(withCells(undefined)));
		expect(untiled).not.toContain("layout: tile");
		expect(untiled).not.toContain(" @ ");

		// A list with no tile keeps every column a field, so its search matches
		// the off-screen ones; a tile list's search does not.
		expect(untiled).toContain(
			"      saved_off_screen (the list's search matches these):",
		);
		expect(tiled).toContain("      saved_off_screen:\n");
		expect(tiled).not.toContain("the list's search matches these");
	});

	it("summary says which columns are not on the list, and keeps the search note to columns it carries", () => {
		const base = independentlyArrangedDoc();
		const config = base.modules[MOD_A]?.caseListConfig;
		if (config === undefined) throw new Error("fixture config missing");
		const detailOnly = plainColumn(
			testUuid("eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee"),
			"external_id",
			"External ID",
			{ visibleInList: false, notOnList: true },
		);
		const offScreen = plainColumn(
			testUuid("ffffffff-ffff-ffff-ffff-ffffffffffff"),
			"date_opened",
			"Opened",
			{ visibleInList: false, visibleInDetail: false, notOnList: true },
		);
		const added = [detailOnly, offScreen];
		const doc = {
			...base,
			modules: {
				...base.modules,
				[MOD_A]: {
					...base.modules[MOD_A],
					caseListConfig: {
						...config,
						columns: [...config.columns, ...added],
						listColumnOrder: [
							...config.listColumnOrder,
							...added.map((column) => column.uuid),
						],
						detailColumnOrder: [
							...config.detailColumnOrder,
							...added.map((column) => column.uuid),
						],
					},
				},
			},
		};
		const summary = summarizeBlueprint(expectAdmittedDoc(doc));
		const detailLine = summary
			.split("\n")
			.find((line) => line.includes(String(detailOnly.uuid)));
		expect(detailLine).toMatch(/External ID.*\(not on the list\)$/);
		expect(summary).not.toContain("saved_off_screen");
		const offTheList = summary.indexOf("      saved_off_the_list:");
		expect(offTheList).toBeGreaterThan(-1);
		expect(summary.slice(offTheList)).toContain(String(offScreen.uuid));
	});
});
