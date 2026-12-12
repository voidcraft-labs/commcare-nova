// The list's filter box over production columns and the list's own order
// plan: which fields fuzzy search reads (a field's sort text, which a field
// with no sort key lacks and a carrier holds as its raw value), the order each
// platform shows the matches in, and what an empty or all-space box does.

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	type ListFilterOptions,
	readFilteredPage,
	rowsMatchingFilterText,
} from "@/components/preview/shared/listFilter";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import {
	type CaseListConfig,
	type Column,
	calculatedColumn,
	dateColumn,
	plainColumn,
	proseText,
	simpleSearchInputDef,
	tileCell,
} from "@/lib/domain";
import {
	eq,
	ifExpr,
	input,
	literal,
	prop,
	term,
} from "@/lib/domain/expression";
import { projectProseTemplate } from "@/lib/domain/prose";
import { assertAdmittedPreviewDoc } from "@/lib/preview/__tests__/fixtures/admittedDoc";
import type { ColumnDisplayContext } from "@/lib/preview/columnDisplay";
import type { CaseRowWithCalculated } from "@/lib/preview/engine/caseDataBindingTypes";
import { previewCaseListOrderPlan } from "@/lib/preview/engine/caseListOrder";
import { previewDataRefusalSubject } from "@/lib/preview/engine/dataRefusal";
import { previewPlatformRules } from "@/lib/preview/platform";
import { dataRefusalCopy } from "@/lib/preview/runtimeMessages";

const NAME = testUuid("list-filter-name");
const VILLAGE = testUuid("list-filter-village");

const DISPLAY: ColumnDisplayContext = {
	calculatedTemporalTypes: new Map(),
	caseProperties: [],
	today: new Date("2026-05-06T12:00:00Z"),
	projectProse: (template) =>
		projectProseTemplate(template, { fields: {}, forms: {}, fieldOrder: {} })
			.text,
};

const NO_IMAGES = () => undefined;
const WEB_APPS = previewPlatformRules("web-apps").listFilter;
const ANDROID = previewPlatformRules("android").listFilter;

function client(
	id: string,
	name: string,
	village?: string,
): CaseRowWithCalculated {
	return {
		case_id: id,
		case_type: "client",
		case_name: name,
		app_id: "app",
		owner_id: "worker",
		status: "open",
		opened_on: null,
		modified_on: null,
		closed_on: null,
		external_id: null,
		parent_case_id: null,
		properties: village === undefined ? {} : { village },
		calculated: {},
	} as CaseRowWithCalculated;
}

/** The list's shown columns and its order plan, as the running list reads them. */
function listOf(
	columns: Column[],
	tile: boolean,
	settings?: Pick<CaseListConfig, "searchInputs" | "optimizations">,
) {
	const config: CaseListConfig = {
		columns,
		listColumnOrder: columns.map((column) => column.uuid),
		detailColumnOrder: columns.map((column) => column.uuid),
		searchInputs: [],
		...settings,
		...(tile && { tile: {} }),
	};
	const doc = buildDoc({
		appName: "Clients",
		caseTypes: [
			{
				name: "client",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "village", label: proseText("Village"), data_type: "text" },
					{
						name: "visit_date",
						label: proseText("Visit date"),
						data_type: "date",
					},
				],
			},
		],
		modules: [
			{
				name: "Clients",
				caseType: "client",
				caseListMenuItem: {},
				caseListConfig: config,
			},
		],
	});
	const mod = doc.modules[doc.moduleOrder[0]];
	return {
		doc,
		shown: columns.filter((column) => column.visibleInList !== false),
		plan: previewCaseListOrderPlan(mod, doc, config),
	};
}

/** A list of names, ordered by name, and a shown village with no sort key. */
const namesAndVillages = () =>
	listOf(
		[
			plainColumn(NAME, "case_name", "Name", {
				sort: { direction: "asc", priority: 0 },
			}),
			plainColumn(VILLAGE, "village", "Village"),
		],
		false,
	);

function filtered(
	list: ReturnType<typeof listOf>,
	rows: readonly CaseRowWithCalculated[],
	text: string,
	options: ListFilterOptions,
): string[] {
	return rowsMatchingFilterText(
		list.shown,
		rows,
		text,
		DISPLAY,
		list.plan,
		options,
	).map((row) => row.case_id);
}

describe("the fields fuzzy search reads", () => {
	const amina = client("amina", "Amina", "Riverside");

	it("never matches a near miss on a field that keeps no sort key", () => {
		// The village is shown, holds no rule and keeps no key, so the device
		// has no sort text to read a near miss against.
		expect(
			filtered(namesAndVillages(), [amina], "rivrside", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual([]);
		// Its shown text still matches the exact term.
		expect(
			filtered(namesAndVillages(), [amina], "riverside", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["amina"]);
	});

	it("matches a near miss on a carrier's raw value", () => {
		// In a tile list an order rule on a column hidden from Results is a
		// carrier, whose raw value is its own sort text.
		const tileList = listOf(
			[
				plainColumn(NAME, "case_name", "Name", { tile: tileCell(0, 0, 12, 1) }),
				plainColumn(VILLAGE, "village", "Village", {
					visibleInList: false,
					sort: { direction: "asc", priority: 0 },
				}),
			],
			true,
		);
		expect(tileList.plan.carriers.map((carrier) => carrier.property)).toEqual([
			"village",
		]);
		expect(
			filtered(tileList, [amina], "rivrside", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["amina"]);
		expect(
			filtered(tileList, [amina], "rivrside", {
				fuzzy: false,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual([]);
	});

	it("matches a near miss on a sorted field's words", () => {
		expect(
			filtered(namesAndVillages(), [client("a", "Amina Smyth")], "smith", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["a"]);
	});
});

describe("an optimized Android Search column with an unloaded answer", () => {
	const prompt = testUuid("list-filter-prompt");
	const status = testUuid("list-filter-status");
	const note = testUuid("list-filter-note");
	const ready = { uuid: testUuid("list-filter-ready"), label: "Ready" };
	// Search calculations cannot carry an authored sort. A translated
	// calculation has its own key even when Name orders the list. Deferring
	// Note selects Android's optimized reader for every column.
	const list = (translated: boolean) =>
		listOf(
			[
				plainColumn(NAME, "case_name", "Name", {
					sort: { direction: "asc", priority: 0 },
				}),
				{
					...calculatedColumn(
						status,
						"Status",
						translated
							? { kind: "case-text", textUuid: ready.uuid }
							: term(literal(ready.label)),
						{ visibleInDetail: false },
					),
					...(translated && { texts: [ready] }),
					searchResultCalculation: {
						expression: ifExpr(
							eq(prop("client", "case_name"), literal("Zara")),
							term(input(prompt)),
							term(literal("Riverside")),
						),
					},
				},
				plainColumn(VILLAGE, "village", "Village", {
					sort: { direction: "asc", priority: 1 },
				}),
				{
					...calculatedColumn(note, "Note", term(literal("Open"))),
					loadBehavior: "defer",
				},
			],
			false,
			{
				optimizations: true,
				searchInputs: [
					simpleSearchInputDef(prompt, "village", "Village", "text", "village"),
				],
			},
		);
	const withKey = list(true);
	const withoutKey = list(false);
	const options = {
		fuzzy: true,
		rules: ANDROID,
		edited: true,
		imageReference: NO_IMAGES,
	};
	const earlier = {
		...client("a", "Adele"),
		calculated: { [status]: "Riverside", [note]: "Open" },
	};
	const diagnosticText = {
		...client("z", "Zara", "Riverside"),
		calculated: {
			[status]: "<invalid xpath: Montréal has not been loaded>",
			[note]: "Open",
		},
	};
	const failed = { ...diagnosticText, androidSearchCellErrors: [status] };
	const page = [earlier, failed];
	const read = (text: string) =>
		readFilteredPage(withKey.shown, page, text, DISPLAY, withKey.plan, options);

	it("admits both lists and gives only the translated Status a sort key", () => {
		for (const { doc, plan } of [withKey, withoutKey]) {
			assertAdmittedPreviewDoc(doc);
			expect(plan.fields[0].key).toMatchObject({ property: "case_name" });
			expect(plan.fields[1].column.uuid).toBe(status);
			expect(plan.fields[1].rule).toBeUndefined();
			expect(plan.fields[2].key).toMatchObject({ property: "village" });
		}
		expect(withKey.plan.fields[1].key).toEqual({
			kind: "calculated",
			column: status,
		});
		expect(withoutKey.plan.fields[1].key).toBeUndefined();
	});

	it("withholds partial matches and recovers on editing or clearing the same page", () => {
		// The second row stops before its village, even though that would match.
		const stopped = read("riverside");
		expect(stopped.rows).toEqual([]);
		if (!stopped.refusal) throw new Error("Expected a stopped filter");
		const subject = previewDataRefusalSubject(stopped.refusal.reason, null);
		expect(subject.kind).toBe("search-answers-not-loaded");
		expect(dataRefusalCopy("eng", "filter", subject)).toMatchObject({
			title: "Android couldn’t filter these results",
			body: expect.stringContaining("change or clear the filter"),
		});
		expect(dataRefusalCopy("spa", "filter", subject)).toMatchObject({
			title: "Android no pudo filtrar estos resultados",
			body: expect.stringContaining("cambiar o borrar el filtro"),
		});
		expect(read("zara")).toEqual({ rows: [failed], refusal: undefined });
		expect(read("")).toEqual({ rows: page, refusal: undefined });
	});

	it("stops on the first fuzzy miss, even for a short second term", () => {
		expect(read("Zara q").refusal?.reason).toEqual({
			kind: "search-answers-not-loaded",
		});
		expect(filtered(withKey, [failed], "Zora XPATH", options)).toEqual(["z"]);
	});

	it("requires a failed sort key and fuzzy search on Android", () => {
		const exact = { ...options, fuzzy: false };
		const web = { ...options, rules: WEB_APPS };
		expect(filtered(withoutKey, [failed], "riverside", options)).toEqual(["z"]);
		expect(filtered(withKey, [failed], "riverside", exact)).toEqual(["z"]);
		expect(filtered(withKey, [failed], "riverside", web)).toEqual(["z"]);
	});

	it("folds accents in ordinary text even when it looks like the diagnostic", () => {
		expect(
			filtered(withKey, [failed], "montreal", { ...options, fuzzy: false }),
		).toEqual([]);
		for (const rules of [ANDROID, WEB_APPS])
			expect(
				filtered(withKey, [diagnosticText], "montreal", { ...options, rules }),
			).toEqual(["z"]);
	});
});

describe("the order of the matches", () => {
	// The near miss comes first in the list's own order.
	const rows = [client("smyth", "Ann Smyth"), client("smith", "Ann Smith")];

	it("keeps the given order with fuzzy search off", () => {
		expect(
			filtered(namesAndVillages(), rows, "ann", {
				fuzzy: false,
				rules: ANDROID,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["smyth", "smith"]);
	});

	it("puts an exact match first on Android, closest first", () => {
		expect(
			filtered(namesAndVillages(), rows, "smith", {
				fuzzy: true,
				rules: ANDROID,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["smith", "smyth"]);
	});

	it("leaves the list's own order in Web Apps", () => {
		expect(
			filtered(namesAndVillages(), rows, "smith", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["smyth", "smith"]);
	});
});

describe("closeness among the rows the list's order ties", () => {
	const VISIT = testUuid("list-filter-visit");
	/* Ordered by village alone; the visit date is shown and keeps a sort key
	 * with no rule, which fuzzy search reads. */
	const byVillage = () =>
		listOf(
			[
				plainColumn(VILLAGE, "village", "Village", {
					sort: { direction: "asc", priority: 0 },
				}),
				dateColumn(VISIT, "visit_date", "Visit", "%Y-%m-%d"),
			],
			false,
		);
	const visit = (id: string, village: string, date: string) =>
		({
			...client(id, id),
			properties: { village, visit_date: date },
		}) as CaseRowWithCalculated;
	/* "2024-05-03" holds the typed text; "2024-05-01" is a near miss of it. */
	const tied = [
		visit("a", "Kano", "2024-05-01"),
		visit("b", "Kano", "2024-05-03"),
	];

	it("keeps the visit date's sort key without a rule", () => {
		const plan = byVillage().plan;
		expect(plan.fields.map((field) => field.rule !== undefined)).toEqual([
			true,
			false,
		]);
		expect(plan.fields[1]?.key).toBeDefined();
	});

	it("puts the closer of two tied rows first in Web Apps, as Formplayer's stable sort leaves them", () => {
		expect(
			filtered(byVillage(), tied, "2024-05-03", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["b", "a"]);
	});

	it("keeps the list's order between rows its order tells apart in Web Apps", () => {
		const apart = [
			visit("a", "Abuja", "2024-05-01"),
			visit("b", "Kano", "2024-05-03"),
		];
		expect(
			filtered(byVillage(), apart, "2024-05-03", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["a", "b"]);
		expect(
			filtered(byVillage(), apart, "2024-05-03", {
				fuzzy: true,
				rules: ANDROID,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["b", "a"]);
	});

	it("leaves tied rows in the list's order with fuzzy search off", () => {
		expect(
			filtered(byVillage(), tied, "2024-05", {
				fuzzy: false,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["a", "b"]);
	});
});

describe("an empty or all-space box", () => {
	const rows = [client("amina", "Amina", "Riverside"), client("blank", "")];

	it("keeps every row for text of spaces alone, on both platforms", () => {
		for (const rules of [WEB_APPS, ANDROID])
			expect(
				filtered(namesAndVillages(), rows, "   ", {
					fuzzy: false,
					rules,
					edited: true,
					imageReference: NO_IMAGES,
				}),
			).toEqual(["amina", "blank"]);
	});

	it("keeps every row for an empty text in Web Apps, edited or not", () => {
		expect(
			filtered(namesAndVillages(), rows, "", {
				fuzzy: false,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["amina", "blank"]);
	});

	it("keeps every row on Android until the worker has edited the box", () => {
		expect(
			filtered(namesAndVillages(), rows, "", {
				fuzzy: false,
				rules: ANDROID,
				edited: false,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["amina", "blank"]);
	});

	it("drops a row whose every field is blank on Android once the box was edited and emptied", () => {
		expect(
			filtered(namesAndVillages(), rows, "", {
				fuzzy: false,
				rules: ANDROID,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["amina"]);
	});
});
