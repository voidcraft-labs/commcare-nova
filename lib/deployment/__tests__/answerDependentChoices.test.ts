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
	/** A language question and a village question whose saved value (or
	 * label) is the alias the language picks. French offers B twice. */
	function aliases(
		seed: string | undefined,
		reads: "value" | "label",
		codes: readonly string[] = ["0", "1", "2"],
	) {
		const { table, rows } = lookupAppFixture(false, true);
		for (const col of table.columns) delete col.index;
		const [code, alias, label] = table.columns;
		const language = testUuid("unlisted-language");
		const french = eq(formField(language), literal("fr"));
		const picked: Expression = {
			kind: "filtered-nodes",
			of: term(tableColumn(table.id, alias.id)),
			where: [ifExpr(french, term(literal(2)), term(literal(1)))],
		};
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
									...(seed !== undefined && { default_value: seed }),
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
										rowLabel:
											reads === "label"
												? picked
												: term(tableColumn(table.id, label.id)),
										rowValue:
											reads === "value"
												? picked
												: term(tableColumn(table.id, code.id)),
									},
								}),
							],
						},
					],
				},
			],
		});
		const source = rows.map((row, i) => ({
			...row,
			values: { ...row.values, [code.id]: codes[i] },
			occurrences: {
				...row.occurrences,
				[alias.id]: [
					["A", "B"],
					["C", "B"],
					["D", "E"],
				][i].map((text) => ({ text, properties: {} })),
			},
		}));
		return { doc, table, rows: source };
	}

	// A fixed default is set once when the form opens, so the answer is still
	// one of the listed choices, that default, or blank.
	it.each([
		["a listed single choice", undefined],
		["a single choice seeded with one of its choices", "'fr'"],
		["a single choice seeded with other text", "concat('fr', 'ench')"],
	] as const)(
		"names a duplicate the answer can offer when it is %s",
		async (_, seed) => {
			const { doc, table, rows } = aliases(seed, "value");
			const { ordinary, streamed } = await verdicts(doc, table, rows);
			expect(ordinary).toEqual([
				["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined],
			]);
			expect(streamed).toEqual(["duplicate"]);
		},
	);

	// A computed default can hold a value no listed choice names. CommCare
	// runs the form; Nova leaves the part that reads it unread and checks
	// the rest, so a clean table never stops an export.
	it("says nothing of a saved value it cannot read without the answer", async () => {
		const { doc, table, rows } = aliases("upper-case('fr')", "value");
		expect(await verdicts(doc, table, rows)).toMatchObject({
			ordinary: [],
			streamed: [],
		});
	});

	// Core reads a question that does not show as blank, so a language that
	// never shows picks the first alias on every row.
	it.each([
		["never shows", "b", []],
		[
			"always shows",
			"a",
			[["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined]],
		],
	] as const)(
		"reads the answer as a worker can give it when its question %s",
		async (_, other, expected) => {
			const { doc, table, rows } = aliases(undefined, "value");
			const language = Object.values(doc.fields).find(
				(field) => field.id === "language",
			);
			if (language?.kind !== "single_select")
				throw new Error("Missing the language question.");
			language.relevant = eq(literal("a"), literal(other));
			expect((await verdicts(doc, table, rows)).ordinary).toEqual(expected);
		},
	);

	it("still checks the saved value when only the label reads the answer", async () => {
		const { doc, table, rows } = aliases("upper-case('fr')", "label", [
			"0",
			"0",
			"2",
		]);
		const { ordinary, streamed } = await verdicts(doc, table, rows);
		expect(ordinary).toEqual([
			["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined],
		]);
		expect(streamed).toEqual(["duplicate"]);
	});
});

/** Three single choices a cascade filter reads, each with `options` choices
 * and a blank, over a table whose `value` column the rows fill. `coupled`
 * puts every answer in one clause, so each combination is evaluated whole. */
function cascade(options: number, values: readonly string[], coupled = false) {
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
	const answered = levels.map((level, i) =>
		eq(tableColumn(table.id, level.id), formField(questions[i])),
	);
	const blank = questions.map((question) =>
		eq(formField(question), literal("")),
	);
	const filter = coupled
		? or(
				and(answered[0], answered[1], answered[2]),
				and(blank[0], blank[1], blank[2]),
			)
		: and(state, kind, area);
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
		const { doc, table, rows } = cascade(2, ["x", "y", "z"], true);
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
		// One clause reads all three answers: 31 values each over 10 rows
		// passes the limit.
		const values = Array.from({ length: 10 }, (_, i) => `v${i}`);
		expect(31 ** 3 * values.length).toBeGreaterThan(CHOICE_ANSWER_CHECK_LIMIT);
		const clean = cascade(30, values, true);
		expect(await verdicts(clean.doc, clean.table, clean.rows)).toMatchObject({
			ordinary: [],
			streamed: [],
		});
		const shared = cascade(30, ["v0", ...values.slice(1, -1), "v0"], true);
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
		// Four passes each spend the whole limit before falling back, which is
		// seconds of work by design: the default five-second limit is too
		// tight on a shared runner.
	}, 30_000);

	it("names a duplicate through clauses that read separate answers", async () => {
		// The three or-clauses each read one answer: 3 x 31 evaluations a
		// row, not 31 cubed.
		const values = Array.from({ length: 10 }, (_, i) => `v${i}`);
		const shared = cascade(30, ["v0", ...values.slice(1, -1), "v0"]);
		const { ordinary, streamed } = await verdicts(
			shared.doc,
			shared.table,
			shared.rows,
		);
		expect(ordinary).toEqual([
			["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined],
		]);
		expect(streamed).toEqual(["duplicate"]);
	});
});

/** Villages filtered by state and by a kind that `any` rows match for
 * every kind: 40 states and 12 kinds over `count` rows, each code used once
 * in each state. */
function villages(count: number, share?: readonly [number, number]) {
	const table = wireTable("villages", [
		{ name: "code", type: "text" },
		{ name: "name", type: "text" },
		{ name: "state", type: "text" },
		{ name: "kind", type: "text" },
	]);
	const [code, name, state, kind] = table.columns;
	const [stateAnswer, kindAnswer] = ["state", "kind"].map((id) =>
		testUuid(`villages-${id}`),
	);
	const choices = (id: string, length: number) =>
		Array.from({ length }, (_, n) => ({
			uuid: testUuid(`villages-${id}-${n}`),
			label: proseText(`${id} ${n + 1}`),
			value: `${id.slice(0, 1)}${n + 1}`,
		}));
	const doc = buildDoc({
		modules: [
			{
				name: "Villages",
				forms: [
					{
						name: "Visit",
						type: "survey",
						fields: [
							f({
								kind: "single_select",
								id: "state",
								uuid: stateAnswer,
								optionsSource: {
									kind: "inline",
									options: choices("state", 40),
								},
							}),
							f({
								kind: "single_select",
								id: "kind",
								uuid: kindAnswer,
								optionsSource: {
									kind: "inline",
									options: choices("kind", 12),
								},
							}),
							f({
								kind: "single_select",
								id: "village",
								optionsSource: {
									kind: "lookup",
									tableId: table.id,
									valueColumnId: code.id,
									labelColumnId: name.id,
									filter: and(
										eq(tableColumn(table.id, state.id), formField(stateAnswer)),
										or(
											eq(tableColumn(table.id, kind.id), formField(kindAnswer)),
											eq(tableColumn(table.id, kind.id), literal("any")),
										),
									),
								},
							}),
						],
					},
				],
			},
		],
	});
	const rows = Array.from({ length: count }, (_, i) =>
		wireRow(table, `village-${i}`, {
			code: `v${Math.floor((share?.[0] === i ? share[1] : i) / 40)}`,
			name: `Village ${i}`,
			state: `s${(i % 40) + 1}`,
			kind: i % 10 === 0 ? "any" : `k${(i % 12) + 1}`,
		}),
	);
	return { doc, table, rows };
}

describe("a filter whose clauses read separate answers", () => {
	it("checks each clause over its own answers, past the product of all of them", async () => {
		const { doc, table, rows } = villages(200);
		// 41 x 13 combinations over 200 rows passes the limit as a product.
		expect(41 * 13 * rows.length).toBeGreaterThan(CHOICE_ANSWER_CHECK_LIMIT);
		expect(await verdicts(doc, table, rows)).toMatchObject({
			ordinary: [],
			streamed: [],
		});
	});

	it("names two villages of one state that share a code", async () => {
		// Row 40 is in row 0's state, and both match every kind.
		const { doc, table, rows } = villages(200, [40, 0]);
		const { ordinary, streamed } = await verdicts(doc, table, rows);
		expect(ordinary).toEqual([
			["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined],
		]);
		expect(streamed).toEqual(["duplicate"]);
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

	// While the question shows, any text can be entered.
	it("names the duplicate when the answer has a display condition", async () => {
		const { doc, table, rows } = districts({ relevant: "true()" });
		const { ordinary, streamed } = await verdicts(doc, table, rows);
		expect(ordinary).toEqual([
			["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined],
		]);
		expect(streamed).toEqual(["duplicate"]);
	});

	it("reports it unverified when the answer has a constraint", async () => {
		const { doc, table, rows } = districts({
			validate: "string-length(.) = 4",
		});
		const { ordinary, streamed } = await verdicts(doc, table, rows);
		expect(ordinary).toEqual([
			["LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED", undefined],
		]);
		expect(streamed).toEqual(["filter-unverified"]);
	});
});

/* Core reads a question that does not show as blank
 * (`XPathPathExpr.getRefValue`), and a choice question that does not show
 * offers nothing. A filter over a scope and a district that shows only for
 * villages never offers, with the scope a district, a row whose parent is a
 * district: no worker reaches it. The same rows under the scope that shows
 * the district are offered together. */
describe("an answer a display condition hides", () => {
	function scoped(
		shape: "free text" | "listed choice" | "the choice question",
		kind: "village" | "district",
	) {
		const table = wireTable("places", [
			{ name: "code", type: "text" },
			{ name: "name", type: "text" },
			{ name: "kind", type: "text" },
			{ name: "parent", type: "text" },
		]);
		const [code, name, kindColumn, parent] = table.columns;
		const scope = testUuid("hidden-scope");
		const district = testUuid("hidden-district");
		const villagesOnly = eq(formField(scope), literal("village"));
		const options = (values: readonly string[]) =>
			values.map((value) => ({
				uuid: testUuid(`hidden-option-${value}`),
				label: proseText(value),
				value,
			}));
		const byKind = eq(tableColumn(table.id, kindColumn.id), formField(scope));
		const doc = buildDoc({
			modules: [
				{
					name: "Places",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [
								f({
									kind: "single_select",
									id: "scope",
									uuid: scope,
									optionsSource: {
										kind: "inline",
										options: options(["village", "district"]),
									},
								}),
								shape === "listed choice"
									? f({
											kind: "single_select",
											id: "district",
											uuid: district,
											relevant: villagesOnly,
											optionsSource: {
												kind: "inline",
												options: options(["P", "Q"]),
											},
										})
									: f({
											kind: "text",
											id: "district",
											uuid: district,
											...(shape === "free text" && { relevant: villagesOnly }),
										}),
								f({
									kind: "single_select",
									id: "place",
									...(shape === "the choice question" && {
										relevant: villagesOnly,
									}),
									optionsSource: {
										kind: "lookup",
										tableId: table.id,
										valueColumnId: code.id,
										labelColumnId: name.id,
										filter:
											shape === "the choice question"
												? byKind
												: and(
														byKind,
														shape === "free text"
															? eq(
																	tableColumn(table.id, parent.id),
																	formField(district),
																)
															: // An `or` the partition can't read: each combination is enumerated.
																or(
																	eq(
																		tableColumn(table.id, parent.id),
																		formField(district),
																	),
																	eq(
																		tableColumn(table.id, parent.id),
																		literal("none"),
																	),
																),
													),
									},
								}),
							],
						},
					],
				},
			],
		});
		// Two rows of one kind share a parent and a code.
		const rows = [
			wireRow(table, "a", { code: "X", name: "First", kind, parent: "P" }),
			wireRow(table, "b", { code: "X", name: "Second", kind, parent: "P" }),
			wireRow(table, "c", {
				code: "Y",
				name: "Third",
				kind: "village",
				parent: "Q",
			}),
		];
		return { doc, table, rows };
	}

	it.each(["free text", "listed choice", "the choice question"] as const)(
		"names no duplicate only a hidden answer would offer (%s)",
		async (shape) => {
			const { doc, table, rows } = scoped(shape, "district");
			expect(await verdicts(doc, table, rows)).toMatchObject({
				ordinary: [],
				streamed: [],
			});
		},
	);

	it.each(["free text", "listed choice", "the choice question"] as const)(
		"names the duplicate the shown answer offers (%s)",
		async (shape) => {
			const { doc, table, rows } = scoped(shape, "village");
			const { ordinary, streamed } = await verdicts(doc, table, rows);
			expect(ordinary).toEqual([
				["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined],
			]);
			expect(streamed).toEqual(["duplicate"]);
		},
	);

	it("leaves it unverified where the display condition reads an answer Nova can't list", () => {
		const { doc, table } = scoped("free text", "district");
		// The scope's display condition now reads the free-text district.
		const scopeField = Object.values(doc.fields).find((f) => f.id === "scope");
		const districtField = Object.values(doc.fields).find(
			(f) => f.id === "district",
		);
		if (scopeField?.kind !== "single_select" || !districtField)
			throw new Error("Missing answers.");
		scopeField.relevant = eq(formField(districtField.uuid), literal("P"));
		const [carrier] = collectLookupOptionsSourceCarriers(doc);
		expect(choicePopulation(doc, carrier, table)).toMatchObject({
			kind: "filtered",
			possibleOnly: true,
		});
	});
});

/* A display condition can depend on the filter's answers without reading
 * them: through another question whose own display condition reads them (a
 * cascade), or through a switch that shows one of two answers the filter
 * reads and never both. Each hides combinations no worker reaches, so the
 * check names no definite duplicate there and reports what it finds
 * unverified. A condition over a question of its own, which the worker
 * answers apart from the filter, still hides nothing. */
describe("a display condition that reads an answer the filter does not read", () => {
	const options = (values: readonly string[], question = "") =>
		values.map((value) => ({
			uuid: testUuid(`apart-option-${question}-${value}`),
			label: proseText(value),
			value,
		}));

	/** `kind = #form/scope and parent = #form/district`, the district shown
	 *  when `gate` is yes. `gate` shows only for villages in a cascade, is
	 *  calculated yes only for villages, and stands apart otherwise. */
	function cascade(
		shape: "cascade" | "calculated" | "apart",
		kind: "village" | "district",
	) {
		const table = wireTable("places", [
			{ name: "code", type: "text" },
			{ name: "name", type: "text" },
			{ name: "kind", type: "text" },
			{ name: "parent", type: "text" },
		]);
		const [code, name, kindColumn, parent] = table.columns;
		const scope = testUuid("apart-scope");
		const gate = testUuid("apart-gate");
		const district = testUuid("apart-district");
		const doc = buildDoc({
			modules: [
				{
					name: "Places",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [
								f({
									kind: "single_select",
									id: "scope",
									uuid: scope,
									optionsSource: {
										kind: "inline",
										options: options(["village", "district"]),
									},
								}),
								shape === "calculated"
									? f({
											kind: "hidden",
											id: "has_district",
											uuid: gate,
											calculate: ifExpr(
												eq(formField(scope), literal("village")),
												term(literal("yes")),
												term(literal("no")),
											),
										})
									: f({
											kind: "single_select",
											id: "has_district",
											uuid: gate,
											...(shape === "cascade" && {
												relevant: eq(formField(scope), literal("village")),
											}),
											optionsSource: {
												kind: "inline",
												options: options(["yes", "no"]),
											},
										}),
								f({
									kind: "text",
									id: "district",
									uuid: district,
									relevant: eq(formField(gate), literal("yes")),
								}),
								f({
									kind: "single_select",
									id: "place",
									optionsSource: {
										kind: "lookup",
										tableId: table.id,
										valueColumnId: code.id,
										labelColumnId: name.id,
										filter: and(
											eq(
												tableColumn(table.id, kindColumn.id),
												formField(scope),
											),
											eq(tableColumn(table.id, parent.id), formField(district)),
										),
									},
								}),
							],
						},
					],
				},
			],
		});
		const rows = [
			wireRow(table, "a", { code: "X", name: "First", kind, parent: "P" }),
			wireRow(table, "b", { code: "X", name: "Second", kind, parent: "P" }),
			wireRow(table, "c", {
				code: "Y",
				name: "Third",
				kind: "village",
				parent: "Q",
			}),
		];
		return { doc, table, rows };
	}

	/** `region = #form/region_a or region = #form/region_b`, each region shown
	 *  for one country, so never both. */
	function sharedSwitch(regions: readonly [string, string]) {
		const table = wireTable("sites", [
			{ name: "code", type: "text" },
			{ name: "name", type: "text" },
			{ name: "region", type: "text" },
		]);
		const [code, name, region] = table.columns;
		const country = testUuid("switch-country");
		const regionA = testUuid("switch-region-a");
		const regionB = testUuid("switch-region-b");
		const regionQuestion = (id: string, uuid: string, shownFor: string) =>
			f({
				kind: "single_select",
				id,
				uuid,
				relevant: eq(formField(country), literal(shownFor)),
				optionsSource: {
					kind: "inline",
					options: options(["r1", "r2"], id),
				},
			});
		const doc = buildDoc({
			modules: [
				{
					name: "Sites",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [
								f({
									kind: "single_select",
									id: "country",
									uuid: country,
									optionsSource: {
										kind: "inline",
										options: options(["A", "B"]),
									},
								}),
								regionQuestion("region_a", regionA, "A"),
								regionQuestion("region_b", regionB, "B"),
								f({
									kind: "single_select",
									id: "site",
									optionsSource: {
										kind: "lookup",
										tableId: table.id,
										valueColumnId: code.id,
										labelColumnId: name.id,
										filter: or(
											eq(tableColumn(table.id, region.id), formField(regionA)),
											eq(tableColumn(table.id, region.id), formField(regionB)),
										),
									},
								}),
							],
						},
					],
				},
			],
		});
		const rows = [
			wireRow(table, "a", { code: "S", name: "First", region: regions[0] }),
			wireRow(table, "b", { code: "S", name: "Second", region: regions[1] }),
		];
		return { doc, table, rows };
	}

	const unverified = {
		ordinary: [["LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED", undefined]],
		streamed: ["filter-unverified"],
	};

	it.each(["cascade", "calculated"] as const)(
		"names no definite duplicate a %s hides",
		async (shape) => {
			const { doc, table, rows } = cascade(shape, "district");
			expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
		},
	);

	it("still reports the duplicate the cascade shows, unverified", async () => {
		const { doc, table, rows } = cascade("cascade", "village");
		expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
	});

	it("names the duplicate where the condition reads a question of its own", async () => {
		const { doc, table, rows } = cascade("apart", "district");
		const { ordinary, streamed } = await verdicts(doc, table, rows);
		expect(ordinary).toEqual([
			["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined],
		]);
		expect(streamed).toEqual(["duplicate"]);
	});

	it("names no definite duplicate a shared switch hides", async () => {
		const { doc, table, rows } = sharedSwitch(["r1", "r2"]);
		expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
	});

	it("still reports the duplicate one region shows, unverified", async () => {
		const { doc, table, rows } = sharedSwitch(["r1", "r1"]);
		expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
	});
});

/* A display condition the choice question and an answer the filter reads have
 * in common (a group both sit in) hides them together: while the choice
 * question shows, the answer shows too, and any value can be given. One the
 * answers have in common, with the choice question outside, hides them all
 * at once, and Core then reads each as blank (`XPathPathExpr.getRefValue`),
 * a combination a worker also reaches by leaving them empty. Neither hides
 * one answer while another shows, so the check stays exact. Conditions the
 * questions do not have in common and that depend on one switch still leave
 * it unverified. */
describe("a display condition the questions have in common", () => {
	type Shape =
		| "one group"
		| "answers in a group"
		| "nested groups"
		| "a switch another group shows"
		| "a group and the question's own condition"
		| "two groups on one switch";

	const options = (values: readonly string[], question: string) =>
		values.map((value) => ({
			uuid: testUuid(`common-option-${question}-${value}`),
			label: proseText(value),
			value,
		}));

	/** `kind = #form/scope and parent = #form/district` over places. `visited`
	 *  and `consent` are questions the filter does not read. */
	function grouped(
		shape: Shape,
		rows: readonly { code: string; kind: string; parent: string }[],
	) {
		const table = wireTable("places", [
			{ name: "code", type: "text" },
			{ name: "name", type: "text" },
			{ name: "kind", type: "text" },
			{ name: "parent", type: "text" },
		]);
		const [code, name, kindColumn, parent] = table.columns;
		const visited = testUuid("common-visited");
		const consent = testUuid("common-consent");
		const scope = testUuid("common-scope");
		const district = testUuid("common-district");
		const yesNo = (id: string, uuid: string, relevant?: Expression) =>
			f({
				kind: "single_select",
				id,
				uuid,
				...(relevant && { relevant }),
				optionsSource: { kind: "inline", options: options(["yes", "no"], id) },
			});
		const visitedYes = eq(formField(visited), literal("yes"));
		const scopeQuestion = f({
			kind: "single_select",
			id: "scope",
			uuid: scope,
			optionsSource: {
				kind: "inline",
				options: options(["village", "district"], "scope"),
			},
		});
		const districtQuestion = f({
			kind: "text",
			id: "district",
			uuid: district,
		});
		const place = f({
			kind: "single_select",
			id: "place",
			...(shape === "a group and the question's own condition" && {
				relevant: eq(formField(scope), literal("village")),
			}),
			optionsSource: {
				kind: "lookup",
				tableId: table.id,
				valueColumnId: code.id,
				labelColumnId: name.id,
				filter: and(
					eq(tableColumn(table.id, kindColumn.id), formField(scope)),
					eq(tableColumn(table.id, parent.id), formField(district)),
				),
			},
		});
		const group = (id: string, relevant: Expression, children: unknown[]) =>
			f({ kind: "group", id, relevant, children: children as never });
		const fields = (() => {
			switch (shape) {
				case "one group":
				case "a group and the question's own condition":
					return [
						group("visit", visitedYes, [
							scopeQuestion,
							districtQuestion,
							place,
						]),
					];
				case "answers in a group":
					return [
						group("visit", visitedYes, [scopeQuestion, districtQuestion]),
						place,
					];
				case "nested groups":
					return [
						group("visit", visitedYes, [
							yesNo("consent", consent),
							group("consented", eq(formField(consent), literal("yes")), [
								scopeQuestion,
								districtQuestion,
								place,
							]),
						]),
					];
				case "a switch another group shows":
					// The district's group reads a question the scope's group shows.
					return [
						group("visit", visitedYes, [
							scopeQuestion,
							yesNo("consent", consent),
						]),
						group("consented", eq(formField(consent), literal("yes")), [
							districtQuestion,
						]),
						place,
					];
				case "two groups on one switch":
					return [
						group("visit", visitedYes, [scopeQuestion]),
						group("revisit", eq(formField(visited), literal("no")), [
							districtQuestion,
						]),
						place,
					];
			}
		})();
		const doc = buildDoc({
			modules: [
				{
					name: "Places",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [yesNo("visited", visited), ...fields],
						},
					],
				},
			],
		});
		return {
			doc,
			table,
			rows: rows.map((row, i) =>
				wireRow(table, `row-${i}`, { ...row, name: `Place ${i}` }),
			),
		};
	}

	/** One code under each parent: no two rows offered together share it. */
	const clean = [
		{ code: "X", kind: "village", parent: "P" },
		{ code: "Y", kind: "village", parent: "P" },
		{ code: "X", kind: "village", parent: "Q" },
	];
	/** Two villages of one parent share a code. */
	const duplicate = [
		{ code: "X", kind: "village", parent: "P" },
		{ code: "X", kind: "village", parent: "P" },
	];
	const definite = {
		ordinary: [["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined]],
		streamed: ["duplicate"],
	};

	it.each([
		"one group",
		"answers in a group",
		"nested groups",
		"a switch another group shows",
		"a group and the question's own condition",
	] as const)("finds a clean table clean (%s)", async (shape) => {
		const { doc, table, rows } = grouped(shape, clean);
		expect(await verdicts(doc, table, rows)).toMatchObject({
			ordinary: [],
			streamed: [],
		});
	});

	it.each([
		"one group",
		"answers in a group",
		"nested groups",
		"a switch another group shows",
		"a group and the question's own condition",
	] as const)("names the duplicate a worker meets (%s)", async (shape) => {
		const { doc, table, rows } = grouped(shape, duplicate);
		expect(await verdicts(doc, table, rows)).toMatchObject(definite);
	});

	// The group hides both answers at once: each reads blank, and the
	// choice question, outside it, offers the rows with no kind and no parent.
	it("names the duplicate a hidden group's blank answers offer", async () => {
		const { doc, table, rows } = grouped("answers in a group", [
			{ code: "X", kind: "", parent: "" },
			{ code: "X", kind: "", parent: "" },
		]);
		expect(await verdicts(doc, table, rows)).toMatchObject(definite);
	});

	// The question's own condition still hides the district's rows.
	it("names no duplicate the question's own condition hides inside a group", async () => {
		const { doc, table, rows } = grouped(
			"a group and the question's own condition",
			[
				{ code: "X", kind: "district", parent: "P" },
				{ code: "X", kind: "district", parent: "P" },
			],
		);
		expect(await verdicts(doc, table, rows)).toMatchObject({
			ordinary: [],
			streamed: [],
		});
	});

	// One answer shows when visited is yes and the other when it is no, never both.
	it("names no definite duplicate two groups on one switch hide", async () => {
		const { doc, table, rows } = grouped("two groups on one switch", duplicate);
		expect(await verdicts(doc, table, rows)).toMatchObject({
			ordinary: [["LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED", undefined]],
			streamed: ["filter-unverified"],
		});
	});
});
