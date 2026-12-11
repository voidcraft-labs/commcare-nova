import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { lookupAppFixture } from "@/lib/commcare/__tests__/lookupAppFixtures";
import {
	wireRow,
	wireTable,
} from "@/lib/commcare/lookup/__tests__/lookupWireCorpus";
import {
	CHOICE_ANSWER_CHECK_LIMIT,
	choicePopulation,
} from "@/lib/commcare/lookup/choiceReachability";
import { lookupSelectSourceRowFindings } from "@/lib/commcare/lookup/selectSourceRows";
import { runValidation } from "@/lib/commcare/validator/runner";
import {
	underMeter,
	WorkLimitReached,
	WorkMeter,
} from "@/lib/commcare/workMeter";
import { collectLookupOptionsSourceCarriers } from "@/lib/doc/lookupReferences";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import type { BlueprintDoc } from "@/lib/domain";
import { proseText } from "@/lib/domain";
import {
	and,
	eq,
	formField,
	ifExpr,
	literal,
	or,
	tableColumn,
	term,
} from "@/lib/domain/expression";
import type { Expression } from "@/lib/domain/expression/types";
import { parseLookupRevision } from "@/lib/lookup/schema";
import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { verifyWorkerChoices } from "../workerChoiceProof";

const context = (table: LookupTableDefinition) =>
	({
		kind: "available",
		projectId: "project-answer-choices",
		projectRevision: parseLookupRevision("1"),
		definitions: [table],
	}) as const;

/** The verdict of both row checks: the snapshot one and a worker's streamed one. */
async function verdicts(
	doc: BlueprintDoc,
	table: LookupTableDefinition,
	rows: readonly LookupFixtureRow[],
) {
	expect(runValidation(doc, context(table))).toEqual([]);
	const ordinary = lookupSelectSourceRowFindings(doc, {
		...context(table),
		rowsByTable: new Map([[table.id, rows]]),
	});
	const source = rows.map((row) => ({ row }));
	const streamed = await verifyWorkerChoices(
		doc,
		table,
		async function* () {
			yield* source;
		},
		{
			workerBinding: "served fixture",
			reopenRow: async (p) => source[p - 1],
		},
	);
	return {
		ordinary: ordinary.map((e) => [e.code, e.details?.reason]),
		streamed: streamed.issues.map((e) => e.kind),
		messages: ordinary.map((e) => userFacingError(e)),
	};
}

describe("a choice label, value or sort that reads an earlier answer", () => {
	// The saved value is the alias the language picks. A seeded single choice
	// can hold an answer its listed choices do not, so Nova cannot list it.
	it.each([
		["a seeded single choice", "seeded"],
		["a listed single choice", "listed"],
	] as const)(
		"checks the rows or says it cannot when the answer is %s",
		async (_, mode) => {
			const { table, rows } = lookupAppFixture(false, true);
			for (const col of table.columns) delete col.index;
			const [code, alias, label] = table.columns;
			const language = testUuid("unlisted-language");
			const french = eq(formField(language), literal("fr"));
			const doc = buildDoc({
				modules: [
					{
						name: "Visits",
						forms: [
							{
								name: "Visit",
								type: "survey",
								fields: [
									f({
										kind: "single_select",
										id: "language",
										uuid: language,
										...(mode === "seeded" && { default_value: "'fr'" }),
										optionsSource: {
											kind: "inline",
											options: ["en", "fr"].map((value) => ({
												uuid: testUuid(`unlisted-${value}`),
												label: proseText(value),
												value,
											})),
										},
									}),
									f({
										kind: "single_select",
										id: "village",
										optionsSource: {
											kind: "query",
											rows: {
												kind: "table-rows",
												tableId: table.id,
												where: [],
											},
											rowLabel: term(tableColumn(table.id, label.id)),
											rowValue: {
												kind: "filtered-nodes",
												of: term(tableColumn(table.id, alias.id)),
												where: [
													ifExpr(french, term(literal(2)), term(literal(1))),
												],
											},
										},
									}),
								],
							},
						],
					},
				],
			});
			// French offers B twice: a duplicate under one answer.
			const source = rows.map((row, i) => ({
				...row,
				values: { ...row.values, [code.id]: String(i) },
				occurrences: {
					...row.occurrences,
					[alias.id]: [
						["A", "B"],
						["C", "B"],
						["D", "E"],
					][i].map((text) => ({ text, properties: {} })),
				},
			}));
			const { ordinary, streamed, messages } = await verdicts(
				doc,
				table,
				source,
			);
			if (mode === "listed") {
				expect(ordinary).toEqual([
					["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined],
				]);
				expect(streamed).toEqual(["duplicate"]);
				return;
			}
			expect(ordinary).toEqual([
				["LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED", "answers-unlisted"],
			]);
			expect(streamed).toEqual(["answers-unlisted"]);
			expect(messages[0]).toContain("earlier answers Nova cannot list");
		},
	);
});

/** Three single choices a cascade filter reads, each with `options` choices
 * and a blank, over a table whose `value` column the rows fill. */
function cascade(options: number, values: readonly string[]) {
	const table = wireTable("cascade", [
		{ name: "value", type: "text" },
		{ name: "label", type: "text" },
		{ name: "state", type: "text" },
		{ name: "kind", type: "text" },
		{ name: "area", type: "text" },
	]);
	const [value, label, ...levels] = table.columns;
	const rows = values.map((code, i) =>
		wireRow(table, `row-${i}`, {
			value: code,
			label: `Row ${i}`,
			state: "s1",
			kind: "k1",
			area: "a1",
		}),
	);
	const questions = levels.map((level) =>
		testUuid(`cascade-${level.wireName}`),
	);
	// "Show everything until answered": or-clauses the leading-equality
	// analysis does not read, so each combination of answers is evaluated.
	const [state, kind, area] = levels.map(
		(level, i): Expression =>
			or(
				eq(tableColumn(table.id, level.id), formField(questions[i])),
				eq(formField(questions[i]), literal("")),
			),
	);
	const filter = and(state, kind, area);
	const doc = buildDoc({
		modules: [
			{
				name: "Facilities",
				forms: [
					{
						name: "Visit",
						type: "survey",
						fields: [
							...levels.map((level, i) =>
								f({
									kind: "single_select",
									id: level.wireName,
									uuid: questions[i],
									optionsSource: {
										kind: "inline",
										options: Array.from({ length: options }, (_, n) => ({
											uuid: testUuid(`cascade-${level.wireName}-${n}`),
											label: proseText(`${level.wireName} ${n}`),
											value: `${level.wireName.slice(0, 1)}${n + 1}`,
										})),
									},
								}),
							),
							f({
								kind: "single_select",
								id: "facility",
								optionsSource: {
									kind: "lookup",
									tableId: table.id,
									valueColumnId: value.id,
									labelColumnId: label.id,
									filter,
								},
							}),
						],
					},
				],
			},
		],
	});
	return { doc, table, rows };
}

describe("a filter over the combinations of earlier answers", () => {
	it("enumerates the combinations within the limit and names a duplicate offered together", async () => {
		const { doc, table, rows } = cascade(2, ["x", "x", "y"]);
		const [carrier] = collectLookupOptionsSourceCarriers(doc);
		expect(choicePopulation(doc, carrier, table).kind).toBe("closed-answers");
		const { ordinary, streamed } = await verdicts(doc, table, rows);
		expect(ordinary).toEqual([
			["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined],
		]);
		expect(streamed).toEqual(["duplicate"]);
	});

	it("charges each evaluation to the running work meter", () => {
		const { doc, table, rows } = cascade(2, ["x", "y", "z"]);
		const read = () =>
			lookupSelectSourceRowFindings(doc, {
				...context(table),
				rowsByTable: new Map([[table.id, rows]]),
			});
		// 3 answers of 3 values each over 3 rows: 81 evaluations a pass.
		const counted = new WorkMeter({ limit: Number.POSITIVE_INFINITY });
		expect(underMeter(counted, read)).toEqual([]);
		expect(counted.byKind.visit).toBeGreaterThanOrEqual(81);
		const limited = new WorkMeter({ limit: 80 });
		expect(() => underMeter(limited, read)).toThrow(WorkLimitReached);
	});

	it("checks every row as a superset past the limit, and reports a finding there unverified", async () => {
		// 31 values for each of three answers over 10 rows passes the limit.
		const values = Array.from({ length: 10 }, (_, i) => `v${i}`);
		expect(31 ** 3 * values.length).toBeGreaterThan(CHOICE_ANSWER_CHECK_LIMIT);
		const clean = cascade(30, values);
		expect(await verdicts(clean.doc, clean.table, clean.rows)).toMatchObject({
			ordinary: [],
			streamed: [],
		});
		const shared = cascade(30, ["v0", ...values.slice(1, -1), "v0"]);
		const { ordinary, streamed, messages } = await verdicts(
			shared.doc,
			shared.table,
			shared.rows,
		);
		expect(ordinary).toEqual([
			["LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED", "answer-combinations"],
		]);
		expect(streamed).toEqual(["answer-combinations"]);
		expect(messages[0]).toContain(
			"more combinations of earlier answers than Nova checks",
		);
	});
});

describe("an equality with an earlier answer that may not reach every row value", () => {
	function districts(answer: Partial<{ validate: string; relevant: string }>) {
		const table = wireTable("facilities", [
			{ name: "code", type: "text" },
			{ name: "name", type: "text" },
			{ name: "district", type: "text" },
		]);
		const [code, name, district] = table.columns;
		const question = testUuid("district-answer");
		const doc = buildDoc({
			modules: [
				{
					name: "Facilities",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [
								f({
									kind: "text",
									id: "district",
									uuid: question,
									...answer,
								}),
								f({
									kind: "single_select",
									id: "facility",
									optionsSource: {
										kind: "lookup",
										tableId: table.id,
										valueColumnId: code.id,
										labelColumnId: name.id,
										filter: eq(
											tableColumn(table.id, district.id),
											formField(question),
										),
									},
								}),
							],
						},
					],
				},
			],
		});
		// Two placeholder rows share a code and a district no four-digit
		// answer equals.
		const rows = [
			wireRow(table, "a", { code: "F1", name: "First", district: "N/A" }),
			wireRow(table, "b", { code: "F1", name: "Second", district: "N/A" }),
			wireRow(table, "c", { code: "F2", name: "Third", district: "1234" }),
		];
		return { doc, table, rows };
	}

	it("names the duplicate when any text can be entered", async () => {
		const { doc, table, rows } = districts({});
		expect((await verdicts(doc, table, rows)).ordinary).toEqual([
			["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined],
		]);
	});

	it.each([
		["a constraint", { validate: "string-length(.) = 4" }],
		["a display condition", { relevant: "true()" }],
	])("reports it unverified when the answer has %s", async (_, answer) => {
		const { doc, table, rows } = districts(answer);
		const { ordinary, streamed } = await verdicts(doc, table, rows);
		expect(ordinary).toEqual([
			["LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED", undefined],
		]);
		expect(streamed).toEqual(["filter-unverified"]);
	});
});
