import { expect, it } from "vitest";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { lookupAppFixture } from "@/lib/commcare/__tests__/lookupAppFixtures";
import { wireRow } from "@/lib/commcare/lookup/__tests__/lookupWireCorpus";
import { lookupSelectSourceRowFindings } from "@/lib/commcare/lookup/selectSourceRows";
import type { ReadDraft } from "@/lib/commcare/reader/types";
import { planDeclarationChoices } from "@/lib/doc/platformDeclaration";
import { eq, literal, tableColumn, term } from "@/lib/domain/expression";
import type { Expression } from "@/lib/domain/expression/types";
import { PLATFORMS } from "@/lib/domain/platforms";
import { circumstanceFinding } from "@/lib/publish/hqFindings";
import { candidateChoiceFindings } from "../choiceFixtures";
import { type ReadingProjectData, readingChoiceFindings } from "../index";

/* A question offering the second row of a table whose fields' indexes
 * CommCare HQ never showed: indexed on `province`, the device sorts the
 * fixture so the second row is the one with a blank code; otherwise it is
 * not. Which it is depends on an index Nova did not read. */
function positionalChoice(besides: readonly ReturnType<typeof f>[] = []) {
	const { table, rows, context } = lookupAppFixture();
	const [code, name, province] = table.columns;
	const project = (id: typeof code.id): Expression => ({
		kind: "term",
		term: tableColumn(table.id, id),
	});
	const doc = buildDoc({
		modules: [
			{
				name: "Health",
				forms: [
					{
						name: "Visit",
						type: "survey",
						fields: [
							f({
								kind: "single_select",
								id: "village",
								optionsSource: {
									kind: "query",
									rows: {
										kind: "table-rows",
										tableId: table.id,
										where: [
											{ kind: "term", term: { kind: "literal", value: 2 } },
										],
									},
									rowLabel: project(name.id),
									rowValue: project(code.id),
								},
							}),
							...besides,
						],
					},
				],
			},
		],
	});
	for (const column of table.columns) column.index = "unobserved";
	const snapshot = {
		...context,
		definitions: [table],
		rowsByTable: new Map([
			[
				table.id,
				rows.map((row, i) => ({
					...row,
					values: {
						[code.id]: ["A", "B", ""][i],
						[name.id]: ["Alpha", "Beta", "Gamma"][i],
						[province.id]: ["a", "c", "b"][i],
					},
				})),
			],
		]),
	};
	return { doc, snapshot, table };
}

it("never words choices that depend on an index no read showed as rows to change: it is Nova's own defect", () => {
	const { doc, snapshot } = positionalChoice();
	/* The validator's own reason. No reading binds such a table: where each
	 * shape goes instead is in lookupTables.test.ts ("withdraws use-project
	 * where the Project's table, managed in another project space, ..."). */
	expect(
		lookupSelectSourceRowFindings(doc, snapshot).map((error) => error.code),
	).toEqual(["LOOKUP_CHOICE_INDEX_UNOBSERVED"]);
	const data = { gathered: { tables: [] } } as unknown as ReadingProjectData;
	expect(() => readingChoiceFindings(data, doc, snapshot)).toThrow(
		/A question's choices depend on a lookup index the reading never read\./,
	);
});

it.each(["filter", "label", "sort"] as const)(
	"names the failing choice %s instead of the saved value on bring-in",
	(role) => {
		const fixture = positionalChoice();
		const { snapshot, table } = fixture;
		for (const column of table.columns) delete column.index;
		const invalid = eq(
			{
				kind: "call",
				fn: "selected-at",
				args: [term(literal("one")), term(literal(1))],
			},
			literal("one"),
		);
		const column = table.columns[role === "sort" ? 2 : 1];
		const projected: Expression = {
			kind: "filtered-nodes",
			of: term(tableColumn(table.id, column.id)),
			where: [invalid],
		};
		const doc = editDoc(fixture.doc, (doc) => {
			const [field] = Object.values(doc.fields);
			if (
				field.kind !== "single_select" ||
				field.optionsSource.kind !== "query" ||
				field.optionsSource.rows.kind !== "table-rows"
			)
				throw new Error("Missing the village query.");
			const query = field.optionsSource;
			if (role === "filter") field.optionsSource.rows.where = [invalid];
			else if (role === "label") query.rowLabel = projected;
			else query.rowSort = projected;
		});
		const data = { gathered: { tables: [] } } as unknown as ReadingProjectData;
		expect(readingChoiceFindings(data, doc, snapshot)).toEqual([
			circumstanceFinding(
				"table-choices-unusable",
				{ kind: "lookup-table", tag: table.tag },
				{
					name:
						role === "filter"
							? `${table.tag} (the choice filter)`
							: `${table.tag} (the field ${column.wireName})`,
				},
			),
		]);
	},
);

it("says CommCare HQ refused the read where it refused the index", () => {
	const { doc, snapshot, table } = positionalChoice();
	const data = {
		gathered: { tables: [] },
		deniedIndexTags: new Set([table.tag]),
	} as unknown as ReadingProjectData;
	expect(readingChoiceFindings(data, doc, snapshot)).toEqual([
		circumstanceFinding(
			"cannot-read-worker-data",
			{ kind: "lookup-table", tag: table.tag },
			{},
		),
	]);
});

/* Bring-in reads an app once per declaration candidate
 * (`choiceFixtures.ts::candidateChoiceFindings`: both platforms, Android only,
 * Web Apps only, and the date-and-time split of both and of Web Apps) and says
 * why a single platform is out only from that platform's own candidates
 * (`readingLookupDeclarations`' `excludedTables`). So a table finding a
 * both-platforms candidate carried alone would remove its offer with nothing
 * said. None can: every finding `readingChoiceFindings` makes is the table's
 * own (rows HQ never served, a value a device can't hold), or a choice's,
 * judged per platform over the rows that platform's own iteration reaches
 * (`choiceTraversalColumns`, `selectSourceRows.ts::choiceFindingsForTable`),
 * and a both-platforms candidate's are the union of the two platforms'
 * judgements, each the one a single-platform candidate makes; the split
 * changes only date-and-time questions, which no lookup pass reads. This holds
 * that over every candidate, the split ones included, for a choice whose
 * reached row differs by platform: past 1000 rows Android walks an indexed
 * table in row order and Web Apps by its covering index. */
it.each([
	{ blank: "android", at: 1, moment: false },
	{ blank: "web-apps", at: 2, moment: false },
	{ blank: "android", at: 1, moment: true },
	{ blank: "web-apps", at: 2, moment: true },
] as const)(
	"carries no table finding on a both-platforms candidate that no single-platform candidate carries, $blank's row blank, a date-and-time question beside it: $moment",
	async ({ blank, at, moment }) => {
		// A date-and-time question beside the choice makes the draft offer the split candidates.
		const fixture = positionalChoice(
			moment ? [f({ kind: "datetime", id: "seen", label: "Seen" })] : [],
		);
		const { snapshot, table } = fixture;
		// A reading's draft declares no platform; each candidate's mutations do.
		const doc = editDoc(fixture.doc, (doc) => {
			delete doc.appSettings.runsOnlyOn;
		});
		const [code, name, province] = table.columns;
		province.index = "indexed";
		code.index = undefined;
		name.index = undefined;
		// Row order puts row 1 second; the province index puts row 2 second.
		const rows = Array.from({ length: 1001 }, (_, i) =>
			wireRow(table, `both-${i}`, {
				value: i === at ? "" : `c${i}`,
				label: `Name ${i}`,
				province: i === 0 ? "a" : i === 2 ? "b" : `z${i}`,
			}),
		);
		// A first bring-in judges every platform.
		const data = {
			gathered: { tables: [] },
			choicePlatforms: PLATFORMS,
		} as unknown as ReadingProjectData;
		const draft = {
			doc,
			declaration: planDeclarationChoices(doc, { webAppsOnInHq: true }),
			facts: { webAppsOnInHq: true },
		} as unknown as ReadDraft;
		const candidates = await candidateChoiceFindings(
			data,
			{ ...snapshot, rowsByTable: new Map([[table.id, rows]]) },
			draft,
		);
		const placesOf = (both: boolean) =>
			[...candidates].flatMap(([choice, findings]) =>
				(choice.runsOnlyOn === undefined) === both
					? findings.map((one) => JSON.stringify([one.code, one.place]))
					: [],
			);
		const unusable = JSON.stringify([
			"table-choices-unusable",
			{ kind: "lookup-table", tag: table.tag },
		]);
		expect(
			[...candidates].map(([choice, findings]) => [
				choice.runsOnlyOn ?? "both",
				choice.split,
				findings.length > 0,
			]),
		).toEqual(
			moment
				? // Web Apps can't take a date-and-time question unsplit, so both platforms run only split.
					[
						["android", false, blank === "android"],
						["both", true, true],
						["web-apps", true, blank === "web-apps"],
					]
				: [
						["both", false, true],
						["android", false, blank === "android"],
						["web-apps", false, blank === "web-apps"],
					],
		);
		expect(new Set(placesOf(true))).toEqual(new Set([unusable]));
		for (const place of placesOf(true))
			expect(placesOf(false)).toContain(place);
	},
);
