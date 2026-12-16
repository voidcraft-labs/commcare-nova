import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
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
import { parseFormExpressionForSlot } from "@/lib/doc/expressionText";
import { collectLookupOptionsSourceCarriers } from "@/lib/doc/lookupReferences";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import type {
	BlueprintDoc,
	BlueprintDocShape,
	Field,
	SingleSelectField,
	Uuid,
} from "@/lib/domain";
import { proseText, simpleSearchInputDef } from "@/lib/domain";
import {
	and,
	eq,
	formField,
	ifExpr,
	literal,
	lt,
	match,
	neq,
	or,
	tableColumn,
	term,
} from "@/lib/domain/expression";
import type { Choice, Expression } from "@/lib/domain/expression/types";
import type {
	InlineOptionsSource,
	QueriedOptionsSource,
} from "@/lib/domain/fields/selectOptionsSource";
import { exportCarrierFindings } from "@/lib/export/boundaryFindings";
import { parseLookupRevision } from "@/lib/lookup/schema";
import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import {
	verifyWorkerChoices,
	type WorkerChoiceRow,
	workerChoiceFindings,
} from "../workerChoiceProof";

const context = (table: LookupTableDefinition) =>
	({
		kind: "available",
		projectId: "project-answer-choices",
		projectRevision: parseLookupRevision("1"),
		definitions: [table],
	}) as const;

const clean = { ordinary: [], streamed: [] };
const duplicateValue = {
	ordinary: [["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", undefined]],
	streamed: ["duplicate"],
};
const unverified = {
	ordinary: [["LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED", undefined]],
	streamed: ["filter-unverified"],
};
const overLimit = {
	ordinary: [["LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED", "answer-combinations"]],
	streamed: ["answer-combinations"],
};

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
	let passes = 0;
	let reopens = 0;
	const streamed = await verifyWorkerChoices(
		doc,
		table,
		async function* () {
			passes++;
			yield* source;
		},
		{
			workerBinding: "served fixture",
			reopenRow: async (p) => {
				reopens++;
				return source[p - 1];
			},
		},
	);
	return {
		passes,
		reopens,
		ordinary: ordinary.map((e) => [e.code, e.details?.reason]),
		streamed: streamed.issues.map((e) => e.kind),
		messages: ordinary.map((e) => userFacingError(e)),
		details: ordinary.map((e) => e.details),
		workerDetails: workerChoiceFindings(doc, table, streamed).map(
			(e) => e.details,
		),
	};
}

/** The single choice question `id` of `doc`. */
function choiceNamed(doc: BlueprintDocShape, id: string): SingleSelectField {
	const question = Object.values(doc.fields).find((field) => field.id === id);
	if (question?.kind !== "single_select")
		throw new Error(`Missing the ${id} question.`);
	return question;
}

/** `doc` with `edit` applied to its single choice question `id`. */
function editChoice(
	doc: BlueprintDoc,
	id: string,
	edit: (question: SingleSelectField) => void,
): BlueprintDoc {
	return editDoc(doc, (doc) => edit(choiceNamed(doc, id)));
}

/** `doc` with `edit` applied to its field `uuid`, a question of `kind`. */
function editField<K extends Field["kind"]>(
	doc: BlueprintDoc,
	uuid: Uuid,
	kind: K,
	edit: (field: Extract<Field, { kind: K }>) => void,
): BlueprintDoc {
	return editDoc(doc, (doc) => {
		const field = doc.fields[uuid];
		if (field?.kind !== kind) throw new Error(`Missing the ${kind} ${uuid}.`);
		edit(field as Extract<Field, { kind: K }>);
	});
}

/** The choices `question` lists inline. */
function inlineOf(question: Field | undefined): InlineOptionsSource {
	if (
		question?.kind !== "single_select" ||
		question.optionsSource.kind !== "inline"
	)
		throw new Error("Missing the listed choices.");
	return question.optionsSource;
}

/** The query `question` chooses its rows by. */
function queryOf(question: SingleSelectField): QueriedOptionsSource {
	if (question.optionsSource.kind !== "query")
		throw new Error(`Missing the ${question.id} query.`);
	return question.optionsSource;
}

/** The table rows `question`'s query reads. */
function rowsOf(question: SingleSelectField) {
	const { rows } = queryOf(question);
	if (rows.kind !== "table-rows")
		throw new Error(`Missing the ${question.id} table rows.`);
	return rows;
}

/** The alias `projection` of `question`'s query picks from a column. */
function aliasIn(
	question: SingleSelectField,
	projection: "rowValue" | "rowLabel",
) {
	const expression = queryOf(question)[projection];
	if (expression.kind !== "filtered-nodes")
		throw new Error(`Missing the ${question.id} alias.`);
	return expression;
}

/** The table `question` chooses from without a query. */
function lookupOf(question: SingleSelectField) {
	if (question.optionsSource.kind !== "lookup")
		throw new Error(`Missing the ${question.id} table.`);
	return question.optionsSource;
}

/** `doc` with the village question's table rows filtered by `where`. */
const villageWhere = (doc: BlueprintDoc, where: Expression[]) =>
	editChoice(doc, "village", (village) => {
		rowsOf(village).where = where;
	});

describe("a choice label, value or sort that reads an earlier answer", () => {
	/** A language question and a village question whose saved value (or
	 * label) is the alias the language picks. French offers B twice. */
	function aliases(
		seed: string | undefined,
		reads: "value" | "label",
		codes: readonly string[] = ["0", "1", "2"],
		branch?: "same" | "opposite" | "unknown",
		calculated = false,
		before: ReturnType<typeof f>[] = [],
	) {
		const { table, rows } = lookupAppFixture(false, true);
		for (const col of table.columns) delete col.index;
		const [code, alias, label] = table.columns;
		const language = testUuid("unlisted-language");
		const pickLanguage = testUuid("pick-language");
		const preferred = testUuid("preferred-language");
		const french = eq(
			formField(calculated ? preferred : language),
			literal("fr"),
		);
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
								...before,
								...(branch === "unknown"
									? [
											f({
												kind: "text",
												id: "pick_language",
												uuid: pickLanguage,
											}),
										]
									: branch
										? [
												f({
													kind: "single_select",
													id: "pick_language",
													uuid: pickLanguage,
													optionsSource: {
														kind: "inline",
														options: ["yes", "no"].map((value) => ({
															uuid: testUuid(`pick-language-${value}`),
															label: proseText(value),
															value,
														})),
													},
												}),
											]
										: []),
								f({
									kind: "single_select",
									id: "language",
									uuid: language,
									...(branch &&
										branch !== "unknown" && {
											relevant: eq(formField(pickLanguage), literal("yes")),
										}),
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
								...(calculated
									? [
											f({
												kind: "hidden",
												id: "preferred",
												uuid: preferred,
												calculate: ifExpr(
													eq(formField(language), literal("fr")),
													term(literal("fr")),
													term(literal("en")),
												),
											}),
										]
									: []),
								f({
									kind: "single_select",
									id: "village",
									...(branch && {
										relevant: eq(
											formField(pickLanguage),
											literal(branch === "opposite" ? "no" : "yes"),
										),
									}),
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
		const source: LookupFixtureRow[] = rows.map((row, i) => ({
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

	it("applies a filter bound to the English choice before projecting aliases", async () => {
		const { doc, table, rows } = aliases(undefined, "value");
		const village = Object.values(doc.fields).find(
			(field) => field.id === "village",
		);
		if (
			village?.kind !== "single_select" ||
			village.optionsSource.kind !== "query"
		)
			throw new Error("Missing the village query.");
		const parsed = parseFormExpressionForSlot(
			doc,
			{ entity: "field", uuid: village.uuid, slot: "choice_rows" },
			"instance('regions')/regions_list/regions[/data/language = 'en']",
			new Map([[table.id, table]]),
		);
		if (!parsed.ok || parsed.expression?.kind !== "table-rows")
			throw new Error("Expected a filtered table.");
		const filter = parsed.expression;
		expect(filter.where).toMatchObject([
			{ kind: "eq", right: { term: { kind: "choice" } } },
		]);
		const filtered = editChoice(doc, "village", (village) => {
			queryOf(village).rows = filter;
		});
		expect(await verdicts(filtered, table, rows)).toMatchObject(clean);
	});

	function calculatedAliases() {
		const aliased = aliases(undefined, "value", undefined, undefined, true);
		const { table, rows } = aliased;
		const language = aliased.doc.fields[testUuid("unlisted-language")];
		const preferred = aliased.doc.fields[testUuid("preferred-language")];
		const village = Object.values(aliased.doc.fields).find(
			(field) => field.id === "village",
		);
		if (
			language?.kind !== "single_select" ||
			language.optionsSource.kind !== "inline" ||
			preferred?.kind !== "hidden" ||
			village?.kind !== "single_select" ||
			village.optionsSource.kind !== "query" ||
			village.optionsSource.rows.kind !== "table-rows"
		)
			throw new Error("Missing the language calculation or village query.");
		const doc = editDoc(aliased.doc, (doc) => {
			inlineOf(doc.fields[language.uuid]).options[0].value = "it";
		});
		const answer = formField(language.uuid);
		const upper: Expression = {
			kind: "call",
			fn: "upper-case",
			args: [term(answer)],
		};
		/** `doc` with `edit` applied to its calculated preferred language. */
		const editPreferred = (
			doc: BlueprintDoc,
			edit: (preferred: Extract<Field, { kind: "hidden" }>) => void,
		) => editField(doc, preferred.uuid, "hidden", edit);
		return {
			doc,
			table,
			rows,
			editPreferred,
			french: eq(answer, literal("fr")),
			upper,
		};
	}

	it("keeps the French duplicate when calculating the Italian alias needs the device", async () => {
		let { doc, table, rows, editPreferred, french, upper } =
			calculatedAliases();
		doc = editPreferred(doc, (preferred) => {
			preferred.calculate = ifExpr(french, term(literal("fr")), upper);
		});
		const result = await verdicts(doc, table, rows);
		expect(result).toMatchObject({
			ordinary: [...unverified.ordinary, ...duplicateValue.ordinary],
			streamed: [...unverified.streamed, ...duplicateValue.streamed],
		});
		const column = { columnId: table.columns[1].id };
		expect(result.details[0]).toMatchObject(column);
		expect(result.workerDetails[0]).toMatchObject(column);

		// The French-only filter excludes the unresolved calculation.
		doc = villageWhere(doc, [french]);
		expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
	});

	it("tries both outcomes when a device controls whether a calculation is visible", async () => {
		let { doc, table, rows, editPreferred, upper } = calculatedAliases();
		doc = editPreferred(doc, (preferred) => {
			preferred.calculate = term(literal("fr"));
			preferred.relevant = eq(upper, literal("IT"));
		});
		expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
		// French now gives a definite witness for the same alias.
		doc = editPreferred(doc, (preferred) => {
			preferred.relevant = eq(upper, literal("FR"));
		});
		expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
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
			const aliased = aliases(undefined, "value");
			const { table, rows } = aliased;
			const doc = editChoice(aliased.doc, "language", (language) => {
				language.relevant = eq(literal("a"), literal(other));
			});
			expect((await verdicts(doc, table, rows)).ordinary).toEqual(expected);
		},
	);

	it.each(["same", "opposite"] as const)(
		"projects the alias and checks its question under the %s switch setting",
		async (branch) => {
			for (const calculated of [false, true]) {
				const { doc, table, rows } = aliases(
					undefined,
					"value",
					undefined,
					branch,
					calculated,
				);
				expect(
					await verdicts(doc, table, rows),
					calculated ? "calculation" : "answer",
				).toMatchObject(branch === "same" ? duplicateValue : clean);
			}
		},
	);

	it.each([false, true])(
		"keeps a finite alias check when a separate text answer controls the question (calculated %s)",
		async (calculated) => {
			const { doc, table, rows } = aliases(
				undefined,
				"value",
				undefined,
				"unknown",
				calculated,
			);
			expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
		},
	);

	it("reserves the finite saved aliases when a display calculation exhausts its budget", async () => {
		// 37³ assignments fit the initial count, but each one runs both a
		// Hidden Value and the display condition. The projected aliases
		// still fit in nine row checks and French can still offer B twice.
		const switches = ["province", "district", "group_code"];
		const [a, b, c] = switches.map((id) =>
			eq(formField(testUuid(id)), literal("1")),
		);
		const display = testUuid("show-village");
		const before = [
			...switches.map((id) =>
				f({
					kind: "single_select",
					id,
					uuid: testUuid(id),
					optionsSource: {
						kind: "inline",
						options: Array.from({ length: 36 }, (_, i) => ({
							uuid: testUuid(`${id}-${i}`),
							label: proseText(`Choice ${i}`),
							value: String(i),
						})),
					},
				}),
			),
			f({
				kind: "hidden",
				id: "show_village",
				uuid: display,
				calculate: ifExpr(
					and(a, b, c),
					term(literal("yes")),
					term(literal("no")),
				),
			}),
		];
		const aliased = aliases(
			undefined,
			"value",
			undefined,
			undefined,
			false,
			before,
		);
		const { table, rows } = aliased;
		const doc = editChoice(aliased.doc, "village", (village) => {
			village.relevant = eq(formField(display), literal("yes"));
		});
		expect(await verdicts(doc, table, rows)).toMatchObject(overLimit);
	}, 30_000);

	function manyAliases(reads: "label" | "value", count: number) {
		const aliased = aliases(undefined, reads, ["N", "N", "S"], "same");
		const { table, rows } = aliased;
		const language = aliased.doc.fields[testUuid("unlisted-language")];
		const village = Object.values(aliased.doc.fields).find(
			(field) => field.id === "village",
		);
		if (
			language?.kind !== "single_select" ||
			language.optionsSource.kind !== "inline" ||
			village?.kind !== "single_select" ||
			village.optionsSource.kind !== "query" ||
			village.optionsSource.rows.kind !== "table-rows"
		)
			throw new Error("Missing the language or village question.");
		const doc = editDoc(aliased.doc, (doc) => {
			delete choiceNamed(doc, "village").relevant;
			const options = inlineOf(doc.fields[language.uuid]).options;
			for (let i = options.length; i < 99; i++) {
				options.push({
					uuid: testUuid(`extra-language-${i}`),
					label: proseText(`Language ${i}`),
					value: `l${i}`,
				});
			}
		});
		for (let i = rows.length; i < count; i++) {
			const id = wireRow(table, `alias-${i}`, { value: `v${i}` }).id;
			rows.push({
				...rows[0],
				id,
				values: { ...rows[0].values, [table.columns[0].id]: `v${i}` },
				occurrences: {
					[table.columns[1].id]: [
						{ text: `a${i}`, properties: {} },
						{ text: `b${i}`, properties: {} },
					],
				},
			});
		}
		return { doc, table, rows, language: language.uuid };
	}

	it("keeps checking finite aliases if the completed display masks exceed the remaining work", async () => {
		// 99 languages, blank and hidden cost 99,990 visits. The switch
		// costs three. Testing both possible masks for each answer would
		// cost another 202. The fallback still reads the French duplicate.
		const aliased = manyAliases("value", 990);
		const { table, rows, language } = aliased;
		const doc = villageWhere(aliased.doc, [
			eq(formField(language), literal("fr")),
		]);
		const result = await verdicts(doc, table, rows);
		expect(result.passes).toBeLessThanOrEqual(4);
		expect(result).toMatchObject(overLimit);
		expect(result.details[0]).toMatchObject({
			duplicateValueCount: "1",
			offendingRowCount: "2",
		});
		expect(result.workerDetails[0]).toMatchObject({ offendingRowCount: "2" });
	}, 30_000);

	it("qualifies an exhausted finite column only on reachable rows and preserves the other column", async () => {
		const { doc, table, rows } = manyAliases("label", 1001);
		const result = await verdicts(doc, table, rows);
		expect(result).toMatchObject({
			ordinary: [...duplicateValue.ordinary, ...overLimit.ordinary],
			streamed: [...overLimit.streamed, ...duplicateValue.streamed],
		});
		expect(result.details[1]).toMatchObject({ columnId: table.columns[1].id });
		expect(result.workerDetails[0]).toMatchObject({
			columnId: table.columns[1].id,
		});
		const excluded = villageWhere(doc, [eq(literal("yes"), literal("no"))]);
		expect(await verdicts(excluded, table, rows)).toMatchObject(clean);
	});

	it.each(["it", "fr"] as const)(
		"qualifies a possible conflict when a device can change the selected alias (%s)",
		async (code) => {
			const aliased = aliases(undefined, "value");
			const { table, rows } = aliased;
			const language = aliased.doc.fields[testUuid("unlisted-language")];
			const village = Object.values(aliased.doc.fields).find(
				(field) => field.id === "village",
			);
			if (
				language?.kind !== "single_select" ||
				language.optionsSource.kind !== "inline" ||
				village?.kind !== "single_select" ||
				village.optionsSource.kind !== "query" ||
				village.optionsSource.rowValue.kind !== "filtered-nodes"
			)
				throw new Error("Missing the language or village question.");
			const upper = eq(
				{
					kind: "call",
					fn: "upper-case",
					args: [
						{
							kind: "concat",
							parts: [term(formField(language.uuid)), term(literal(""))],
						},
					],
				},
				literal(code === "it" ? "IT" : "FR"),
			);
			const doc = editDoc(aliased.doc, (doc) => {
				inlineOf(doc.fields[language.uuid]).options[1].value = code;
				aliasIn(choiceNamed(doc, "village"), "rowValue").where = [
					ifExpr(upper, term(literal(2)), term(literal(1))),
				];
			});
			expect(await verdicts(doc, table, rows)).toMatchObject(
				code === "it" ? unverified : duplicateValue,
			);
			// Every row now has one valid, distinct alias. Picking the
			// missing second occurrence would still save a blank.
			const alias = table.columns[1].id;
			const singleton = rows.map((row) => {
				const [first] = row.occurrences?.[alias] ?? [];
				if (!first) throw new Error("Missing the first alias.");
				return {
					...row,
					occurrences: { ...row.occurrences, [alias]: [first] },
				};
			});
			expect(await verdicts(doc, table, singleton)).toMatchObject(
				code === "it"
					? unverified
					: {
							ordinary: [["LOOKUP_SELECT_SOURCE_VALUE_BLANK", undefined]],
							streamed: ["blank"],
						},
			);
		},
	);

	it("retains the duplicate saved code when a label needs the device's locale", async () => {
		const aliased = aliases(undefined, "label", ["0", "0", "2"]);
		const { table, rows } = aliased;
		const depends = eq(
			{ kind: "call", fn: "upper-case", args: [term(literal("i"))] },
			literal("İ"),
		);
		const doc = editChoice(aliased.doc, "village", (village) => {
			aliasIn(village, "rowLabel").where = [
				ifExpr(depends, term(literal(2)), term(literal(1))),
			];
		});
		expect(await verdicts(doc, table, rows)).toMatchObject({
			ordinary: [...duplicateValue.ordinary, ...unverified.ordinary],
			streamed: [...unverified.streamed, ...duplicateValue.streamed],
		});
	});

	it("keeps finite saved aliases under an uncertain row filter", async () => {
		const aliased = aliases(undefined, "value");
		const { table, rows } = aliased;
		const doc = villageWhere(aliased.doc, [
			eq(
				{ kind: "call", fn: "upper-case", args: [term(literal("i"))] },
				literal("İ"),
			),
		]);
		expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
	});

	it.each(["filter", "lazy filter", "display"] as const)(
		"keeps the definite French duplicate when another answer needs a locale (%s)",
		async (slot) => {
			const aliased = aliases(undefined, "value");
			const { table, rows } = aliased;
			const language = aliased.doc.fields[testUuid("unlisted-language")];
			const village = Object.values(aliased.doc.fields).find(
				(field) => field.id === "village",
			);
			if (
				language?.kind !== "single_select" ||
				language.optionsSource.kind !== "inline" ||
				village?.kind !== "single_select" ||
				village.optionsSource.kind !== "query" ||
				village.optionsSource.rows.kind !== "table-rows"
			)
				throw new Error("Missing the language or village question.");
			const answer = formField(language.uuid);
			const french = eq(answer, literal("fr"));
			const condition =
				slot === "lazy filter"
					? ifExpr(
							french,
							french,
							eq(
								{ kind: "call", fn: "upper-case", args: [term(literal("i"))] },
								literal("İ"),
							),
						)
					: eq(
							{ kind: "call", fn: "upper-case", args: [term(answer)] },
							literal("FR"),
						);
			const doc = editDoc(aliased.doc, (doc) => {
				inlineOf(doc.fields[language.uuid]).options[0].value = "it";
				const village = choiceNamed(doc, "village");
				if (slot === "display") village.relevant = condition;
				else rowsOf(village).where = [condition];
			});
			expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
		},
	);

	it.each(["locale", "number", "int"] as const)(
		"keeps a direct code’s definite duplicate separate from an uncertain row filter (%s)",
		async (device) => {
			const aliased = aliases(undefined, "label", ["N", "N", "S"]);
			const { table, rows } = aliased;
			const language = aliased.doc.fields[testUuid("unlisted-language")];
			const village = Object.values(aliased.doc.fields).find(
				(field) => field.id === "village",
			);
			if (
				language?.kind !== "single_select" ||
				language.optionsSource.kind !== "inline" ||
				village?.kind !== "single_select" ||
				village.optionsSource.kind !== "query" ||
				village.optionsSource.rows.kind !== "table-rows"
			)
				throw new Error("Missing the language or village question.");
			const answer = formField(language.uuid);
			const doc = editDoc(aliased.doc, (doc) => {
				inlineOf(doc.fields[language.uuid]).options[0].value = "it";
				const village = choiceNamed(doc, "village");
				queryOf(village).rowLabel = term(
					tableColumn(table.id, table.columns[2].id),
				);
				rowsOf(village).where = [
					device === "locale"
						? eq(
								{ kind: "call", fn: "upper-case", args: [term(answer)] },
								literal("FR"),
							)
						: ifExpr(
								eq(answer, literal("it")),
								eq(
									{
										kind: "call",
										fn: device,
										args: [term(literal("2026-01-01"))],
									},
									literal(20453),
								),
								eq(answer, literal("fr")),
							),
				];
			});
			expect(await verdicts(doc, table, rows)).toMatchObject({
				ordinary: [...unverified.ordinary, ...duplicateValue.ordinary],
				streamed: [...unverified.streamed, ...duplicateValue.streamed],
			});
		},
	);

	it("keeps a definite duplicate under an answer-dependent display with direct columns", async () => {
		const aliased = aliases(undefined, "label", ["N", "N", "S"]);
		const { table, rows } = aliased;
		const language = aliased.doc.fields[testUuid("unlisted-language")];
		const village = Object.values(aliased.doc.fields).find(
			(field) => field.id === "village",
		);
		if (
			language?.kind !== "single_select" ||
			language.optionsSource.kind !== "inline" ||
			village?.kind !== "single_select"
		)
			throw new Error("Missing the language or village question.");
		const [code, , region] = table.columns;
		const answer = formField(language.uuid);
		const doc = editDoc(aliased.doc, (doc) => {
			inlineOf(doc.fields[language.uuid]).options[0].value = "it";
			const village = choiceNamed(doc, "village");
			village.optionsSource = {
				kind: "lookup",
				tableId: table.id,
				labelColumnId: region.id,
				valueColumnId: code.id,
				filter: eq(tableColumn(table.id, region.id), answer),
			};
			village.relevant = eq(
				{ kind: "call", fn: "upper-case", args: [term(answer)] },
				literal("FR"),
			);
		});
		const source = rows.map((row, i) => ({
			...row,
			values: { ...row.values, [region.id]: i < 2 ? "fr" : "it" },
		}));
		expect(await verdicts(doc, table, source)).toMatchObject(duplicateValue);
	});

	function localizedFilter(codes: readonly string[]) {
		const aliased = aliases(undefined, "label", codes);
		const { table, rows } = aliased;
		const language = aliased.doc.fields[testUuid("unlisted-language")];
		const village = Object.values(aliased.doc.fields).find(
			(field) => field.id === "village",
		);
		if (
			language?.kind !== "single_select" ||
			language.optionsSource.kind !== "inline" ||
			village?.kind !== "single_select"
		)
			throw new Error("Missing the language or village question.");
		const [code, , district] = table.columns;
		const doc = editDoc(aliased.doc, (doc) => {
			inlineOf(doc.fields[language.uuid]).options[0].value = "it";
			choiceNamed(doc, "village").optionsSource = {
				kind: "query",
				rows: {
					kind: "table-rows",
					tableId: table.id,
					where: [
						eq(tableColumn(table.id, district.id), {
							kind: "call",
							fn: "upper-case",
							args: [term(formField(language.uuid))],
						}),
					],
				},
				rowValue: term(tableColumn(table.id, code.id)),
				rowLabel: term(tableColumn(table.id, district.id)),
			};
		});
		const source: LookupFixtureRow[] = rows.map((row, i) => ({
			...row,
			values: { ...row.values, [district.id]: ["IT", "İT", "FR"][i] },
		}));
		const answer = formField(language.uuid);
		const device = eq(
			{ kind: "call", fn: "upper-case", args: [term(answer)] },
			literal("IT"),
		);
		return { doc, table, source, code, district, answer, device };
	}

	it("keeps a scalar equality's row groups when only the device knows its text", async () => {
		let { doc, table, source, code, district, answer, device } =
			localizedFilter(["X", "X", "Y"]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		source[1].values[district.id] = "IT";
		expect(await verdicts(doc, table, source)).toMatchObject(unverified);
		source[1].values[code.id] = "Z";
		expect(await verdicts(doc, table, source)).toMatchObject(clean);

		// Only Italian reaches the uncertain comparison. French rows
		// cannot be admitted by replaying the equality with a different
		// language. This holds in either evaluation order.
		const matching = eq(tableColumn(table.id, district.id), answer);
		source[1].values[code.id] = "X";
		const fixtures = [
			table,
			...[code, district].map((index) => ({
				...table,
				columns: table.columns.map((column) =>
					column === index ? { ...column, index: "indexed" as const } : column,
				),
			})),
		];
		for (const predicates of [
			[and(matching, device)],
			[and(device, matching)],
			[device, matching],
			[matching, device],
		]) {
			doc = villageWhere(doc, predicates);
			for (const [i, row] of source.entries())
				row.values[district.id] = i < 2 ? "fr" : "it";
			for (const fixture of fixtures)
				expect(await verdicts(doc, fixture, source)).toMatchObject(clean);
			for (const row of source) row.values[district.id] = "it";
			for (const fixture of fixtures)
				expect(await verdicts(doc, fixture, source)).toMatchObject(unverified);
		}
	});

	it("converts a question to a boolean inside an uncertain conjunction", async () => {
		let { doc, table, source, answer, device } = localizedFilter([
			"X",
			"X",
			"Y",
		]);
		doc = villageWhere(doc, [and(device, term(answer))]);
		expect(await verdicts(doc, table, source)).toMatchObject(unverified);
		doc = villageWhere(doc, [
			and(device, eq(answer, literal("")), term(answer)),
		]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
	});

	it("keeps the exact ordinal before a device-sensitive step on every later row", async () => {
		let { doc, table, source, code, district, device } = localizedFilter([
			"X",
			"X",
			"Y",
		]);
		doc = villageWhere(doc, [term(literal(2)), device]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		source[1].values[code.id] = "Y";
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		source[0].values[code.id] = "";
		source[2].values[code.id] = "";
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		// This switch applies to every row or no rows. The second
		// candidate therefore has the same rank in either order.
		doc = villageWhere(doc, [device, term(literal(2))]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		// The second candidate alone can still expose a bad saved value.
		source[1].values[code.id] = "";
		const result = await verdicts(doc, table, source);
		expect(result).toMatchObject(unverified);
		for (const details of [result.details[0], result.workerDetails[0]])
			expect(details).toMatchObject({
				columnId: code.id,
				offendingRowPositions: "2",
			});
		// The same ordinal counts only survivors of a preceding predicate.
		doc = villageWhere(doc, [
			neq(tableColumn(table.id, district.id), literal("IT")),
			term(literal(2)),
			device,
		]);
		const narrowed = await verdicts(doc, table, source);
		expect(narrowed).toMatchObject(unverified);
		for (const details of [narrowed.details[0], narrowed.workerDetails[0]])
			expect(details).toMatchObject({
				columnId: code.id,
				offendingRowPositions: "3",
			});
		// An uncertain literal conversion has the same rank semantics
		// even when no predicate reads an answer from the form.
		source[1].values[code.id] = "safe";
		doc = villageWhere(doc, [
			term(literal(2)),
			eq(
				{ kind: "call", fn: "upper-case", args: [term(literal("i"))] },
				literal("I"),
			),
		]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
	});

	const pattern = eq(
		{
			kind: "call",
			fn: "replace",
			args: [term(literal("x")), term(literal("x")), term(literal("y"))],
		},
		literal("y"),
	);

	it("runs generated normalization before an authored pattern in the same predicate", async () => {
		let { doc, table, source } = localizedFilter(["X", "Y", "Z"]);
		const input = term(literal(" a "));
		const normalized: Expression = {
			kind: "call",
			fn: "normalize-space",
			args: [input],
		};
		const excluded = eq(normalized, literal("b"));
		doc = villageWhere(doc, [and(excluded, pattern)]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		// These calls print the same XPath as normalize-space. The worker
		// is still required if the authored branch actually runs.
		const written: Expression = {
			kind: "call",
			fn: "replace",
			args: [
				{
					kind: "call",
					fn: "replace",
					args: [input, term(literal("[ \\t\\r\\n]+")), term(literal(" "))],
				},
				term(literal("^ | $")),
				term(literal("")),
			],
		};
		doc = villageWhere(doc, [
			eq(ifExpr(excluded, written, normalized), literal("b")),
		]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		doc = villageWhere(doc, [
			and(eq(normalized, literal("a")), eq(written, literal("a"))),
		]);
		const result = await verdicts(doc, table, source);
		expect(result).toMatchObject(unverified);
		for (const details of [result.details[0], result.workerDetails[0]])
			expect(details).toMatchObject({
				role: "filter",
				offendingRowPositions: "1,2,3",
			});
	});

	it("keeps an indexed sparse-column refusal before an authored pattern", async () => {
		let { doc, table, source } = localizedFilter(["X", "Y", "Z"]);
		const alias = table.columns[1];
		alias.index = "indexed";
		const sparse = source.map((row, i) => ({
			...row,
			occurrences: {
				...row.occurrences,
				[alias.id]: i === 0 ? [] : [{ text: "north", properties: {} }],
			},
		}));
		const prefix = match(
			term(tableColumn(table.id, alias.id)),
			"north",
			"starts-with",
		);
		doc = villageWhere(doc, [prefix, pattern]);
		const result = await verdicts(doc, table, sparse);
		expect(result).toMatchObject({
			ordinary: [["LOOKUP_CHOICE_FILTER_INVALID_PATH", undefined]],
			streamed: ["invalid-filter-path"],
		});
		for (const details of [result.details[0], result.workerDetails[0]])
			expect(details).toMatchObject({
				role: "filter",
				offendingRowPositions: "1,2,3",
			});
		doc = villageWhere(doc, [
			and(eq(literal("a"), literal("b")), pattern),
			prefix,
		]);
		expect(await verdicts(doc, table, sparse)).toMatchObject(clean);
	});

	function constrainedChoices(two = false) {
		const { table, source } = localizedFilter(["X", "Y", "Z"]);
		const [code, alias, label] = table.columns;
		const language = testUuid("constrained-language");
		const [first, second] = [
			testUuid("first-site"),
			testUuid("second-site"),
		].sort();
		const question = (id: string, uuid: typeof first, where: Expression[]) =>
			f({
				kind: "single_select",
				id,
				uuid,
				optionsSource: {
					kind: "query",
					rows: { kind: "table-rows", tableId: table.id, where },
					rowValue: term(tableColumn(table.id, code.id)),
					rowLabel: term(tableColumn(table.id, label.id)),
				},
			});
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
									kind: "text",
									uuid: language,
									id: "language",
									validate: "string-length(.) = 4",
								}),
								...(two ? [question("site", first, [])] : []),
								question("village", second, [
									eq(tableColumn(table.id, alias.id), formField(language)),
								]),
							],
						},
					],
				},
			],
		});
		const field = doc.fields[second];
		if (
			field.kind !== "single_select" ||
			field.optionsSource.kind !== "query" ||
			field.optionsSource.rows.kind !== "table-rows"
		)
			throw new Error("Expected the village query.");
		return { doc, source, table, code, answer: formField(language) };
	}

	it("reports the first question's blank before a later question's uncertain filter on the same rows", async () => {
		const { doc, table, source, code } = constrainedChoices(true);
		source[0].values[code.id] = "";
		const result = await verdicts(doc, table, source);
		expect(result.ordinary[0][0]).toBe("LOOKUP_SELECT_SOURCE_VALUE_BLANK");
		expect(result.streamed[0]).toBe("blank");
		for (const details of [result.details, result.workerDetails])
			expect(details[1]).toMatchObject({ role: "filter" });
	});

	it("checks the fixture prefix even when a validated answer cannot be enumerated", async () => {
		let { doc, table, source, answer } = constrainedChoices();
		const pattern = eq(
			{
				kind: "call",
				fn: "replace",
				args: [term(answer), term(literal("x")), term(literal("y"))],
			},
			literal("y"),
		);
		doc = villageWhere(doc, [and(eq(literal("no"), literal("yes")), pattern)]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		doc = villageWhere(doc, [term(literal(4)), pattern]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		doc = villageWhere(doc, [term(literal(2)), pattern]);
		const second = await verdicts(doc, table, source);
		expect(second).toMatchObject(unverified);
		for (const details of [second.details[0], second.workerDetails[0]])
			expect(details).toMatchObject({
				role: "filter",
				offendingRowPositions: "2",
			});
	});

	it("keeps a failed prefix for every answer that can display the question", async () => {
		const aliased = aliases(undefined, "label");
		const { table, rows } = aliased;
		const language = aliased.doc.fields[testUuid("unlisted-language")];
		const village = Object.values(aliased.doc.fields).find(
			(field) => field.id === "village",
		);
		if (
			language.kind !== "single_select" ||
			language.optionsSource.kind !== "inline" ||
			village?.kind !== "single_select" ||
			village.optionsSource.kind !== "query" ||
			village.optionsSource.rows.kind !== "table-rows"
		)
			throw new Error("Missing the village query.");
		const upper: Expression = {
			kind: "call",
			fn: "upper-case",
			args: [term(formField(language.uuid))],
		};
		let doc = editDoc(aliased.doc, (doc) => {
			inlineOf(doc.fields[language.uuid]).options[0].value = "it";
			const village = choiceNamed(doc, "village");
			village.relevant = eq(upper, literal("FR"));
			rowsOf(village).where = [
				eq(tableColumn(table.id, table.columns[1].id), literal("C")),
				eq(
					{
						kind: "call",
						fn: "replace",
						args: [term(literal("x")), term(literal("x")), term(literal("y"))],
					},
					literal("y"),
				),
				eq({ kind: "today" }, { kind: "today" }),
			];
		});
		const result = await verdicts(doc, table, rows);
		expect(result.ordinary).toEqual([
			...unverified.ordinary,
			["LOOKUP_CHOICE_FILTER_INVALID_PATH", undefined],
		]);
		expect(result.streamed).toEqual([
			...unverified.streamed,
			"invalid-filter-path",
		]);
		doc = editChoice(doc, "village", (village) => {
			village.relevant = eq(upper, literal("IT"));
		});
		expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
	});

	it("reports a free-text pattern only on rows that reach it", async () => {
		let { doc, table, source, answer } = localizedFilter(["X", "Y", "Z"]);
		doc = editDoc(doc, (doc) => {
			doc.fields[answer.uuid] = {
				kind: "text",
				uuid: answer.uuid,
				id: "language",
				label: proseText("Language"),
			};
		});
		doc = villageWhere(doc, [
			eq(
				{
					kind: "call",
					fn: "replace",
					args: [term(answer), term(literal("x")), term(literal("y"))],
				},
				literal("y"),
			),
		]);
		const result = await verdicts(doc, table, source);
		expect(result).toMatchObject(unverified);
		for (const details of [result.details[0], result.workerDetails[0]])
			expect(details).toMatchObject({
				role: "filter",
				offendingRowPositions: "1,2,3",
			});
		const [guarded] = rowsOf(choiceNamed(doc, "village")).where;
		doc = villageWhere(doc, [term(literal(4)), guarded]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		doc = villageWhere(doc, [term(literal(2)), guarded]);
		const second = await verdicts(doc, table, source);
		expect(second).toMatchObject(unverified);
		for (const details of [second.details[0], second.workerDetails[0]])
			expect(details).toMatchObject({
				role: "filter",
				offendingRowPositions: "2",
			});
		doc = villageWhere(doc, [and(eq(literal("no"), literal("yes")), guarded)]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
	});

	it.each(["locale", "pattern"])(
		"keeps definite and conditional filter errors at the rank that reached them (%s)",
		async (uncertainty) => {
			let { doc, table, source, device, answer } = localizedFilter([
				"X",
				"X",
				"Y",
			]);
			const invalid = eq(
				{
					kind: "call",
					fn: "selected-at",
					args: [term(answer), term(literal(1))],
				},
				literal("fr"),
			);
			const italian = eq(answer, literal("it"));
			const second = term(literal(2));
			const guarded = uncertainty === "locale" ? device : pattern;
			for (const [first, last, expected] of [
				[
					invalid,
					guarded,
					{
						ordinary: [["LOOKUP_CHOICE_FILTER_INVALID_PATH", undefined]],
						streamed: ["invalid-filter-path"],
					},
				],
				[guarded, invalid, unverified],
			] as const) {
				doc = villageWhere(doc, [italian, second, first, last]);
				const result = await verdicts(doc, table, source);
				expect(result).toMatchObject(expected);
				for (const details of [result.details[0], result.workerDetails[0]])
					expect(details).toMatchObject({
						role: "filter",
						offendingRowPositions: "2",
					});
			}
			doc = villageWhere(doc, [italian, term(literal(4)), guarded, invalid]);
			expect(await verdicts(doc, table, source)).toMatchObject(clean);
		},
	);

	it("checks both scalar operands before an ordinal or a later exclusion can hide a repeated value", async () => {
		let { doc, table, source } = localizedFilter(["X", "Y", "Z"]);
		const alias = table.columns[1].id;
		const repeated = tableColumn(table.id, alias);
		const converted: Expression = {
			kind: "call",
			fn: "upper-case",
			args: [term(literal("i"))],
		};
		const compare = eq(converted, repeated);
		const excluded = eq(literal("no"), literal("yes"));
		const first = term(literal(1));
		for (const predicates of [
			[compare, first],
			[eq(repeated, converted), first],
			[compare, excluded],
			[and(compare, excluded)],
		]) {
			doc = villageWhere(doc, predicates);
			const result = await verdicts(doc, table, source);
			expect(result).toMatchObject({
				ordinary: [["LOOKUP_CHOICE_FILTER_INVALID_PATH", undefined]],
				streamed: ["invalid-filter-path"],
			});
			for (const details of [result.details[0], result.workerDetails[0]])
				expect(details).toMatchObject({
					role: "filter",
					offendingRowPositions: "1,2,3",
				});
		}
		// No row evaluates the comparison behind a false guard.
		doc = villageWhere(doc, [and(excluded, compare)]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		doc = villageWhere(doc, [compare, first]);
		const scalar = source.map((row) => ({
			...row,
			occurrences: {
				...row.occurrences,
				[alias]: row.occurrences?.[alias]?.slice(0, 1) ?? [],
			},
		}));
		expect(await verdicts(doc, table, scalar)).toMatchObject(clean);
	});

	it("checks a repeated scalar before an uncertain position even if a later predicate excludes the row", async () => {
		let { doc, table, source, answer, device, district } = localizedFilter([
			"X",
			"Y",
			"Z",
		]);
		const alias = table.columns[1].id;
		const rows = source.map((row, i) => ({
			...row,
			occurrences: {
				...row.occurrences,
				[alias]: row.occurrences?.[alias]?.slice(0, i === 0 ? 1 : 2) ?? [],
			},
		}));
		const italian = eq(answer, literal("it"));
		const prefix = [
			italian,
			ifExpr(
				eq(tableColumn(table.id, district.id), literal("IT")),
				device,
				italian,
			),
		];
		const compare = eq(tableColumn(table.id, alias), literal("C"));
		const position: Expression = { kind: "call", fn: "position", args: [] };
		const first = eq(position, literal(1));
		const excluded = eq(literal("no"), literal("yes"));
		for (const predicates of [
			[and(compare, first), excluded],
			[and(compare, first), term(literal(1))],
			[ifExpr(lt(position, literal(4)), compare, excluded), excluded],
		]) {
			doc = villageWhere(doc, [...prefix, ...predicates]);
			const result = await verdicts(doc, table, rows);
			expect(result).toMatchObject({
				ordinary: [["LOOKUP_CHOICE_FILTER_INVALID_PATH", undefined]],
				streamed: ["invalid-filter-path"],
			});
			for (const details of [result.details[0], result.workerDetails[0]])
				expect(details).toMatchObject({
					role: "filter",
					offendingRowPositions: "2,3",
				});
		}
		// Either remaining row can be second. The comparison can now
		// be skipped, so the same refusal is only possible.
		const second = eq(position, literal(2));
		for (const [guard, expected] of [
			[and(second, compare), "2,3"],
			[ifExpr(second, compare, excluded), "2,3"],
			[and(first, compare), "2"],
		] as const) {
			doc = villageWhere(doc, [...prefix, guard, excluded]);
			const possible = await verdicts(doc, table, rows);
			expect(possible).toMatchObject(unverified);
			for (const details of [possible.details[0], possible.workerDetails[0]])
				expect(details).toMatchObject({
					role: "filter",
					offendingRowPositions: expected,
				});
		}
		const fourth = eq(position, literal(4));
		for (const predicates of [
			[and(excluded, compare, first)],
			[and(fourth, compare), excluded],
			[ifExpr(fourth, compare, excluded), excluded],
			[and(first, second, compare)],
			// A numeric result is tested against the same position read
			// in that branch. Neither branch can match its own rank.
			[ifExpr(second, term(literal(1)), term(literal(2))), compare],
		]) {
			doc = villageWhere(doc, [...prefix, ...predicates]);
			expect(await verdicts(doc, table, rows)).toMatchObject(clean);
		}
	});

	it("keeps alternatives for a single explicit position from colliding", async () => {
		let { doc, table, source, answer, device, district, code } =
			localizedFilter(["X", "X", "X"]);
		const italian = eq(answer, literal("it"));
		const prefix = [
			italian,
			ifExpr(
				eq(tableColumn(table.id, district.id), literal("IT")),
				device,
				italian,
			),
		];
		const position: Expression = { kind: "call", fn: "position", args: [] };
		for (const guard of [
			eq(position, literal(2)),
			and(italian, eq(literal(2), position)),
		]) {
			doc = villageWhere(doc, [...prefix, guard]);
			expect(await verdicts(doc, table, source)).toMatchObject(clean);
		}
		doc = villageWhere(doc, [...prefix, lt(position, literal(4))]);
		const result = await verdicts(doc, table, source);
		expect(result).toMatchObject({
			ordinary: [...duplicateValue.ordinary, ...unverified.ordinary],
			streamed: [...duplicateValue.streamed, ...unverified.streamed],
		});
		// Either row 2 or row 3 can be second. After selecting that one
		// row, every later predicate sees it at position one.
		source[2].values[code.id] = "";
		const first = term(literal(1));
		const second = term(literal(2));
		const isFirst = eq(position, literal(1));
		const isSecond = eq(position, literal(2));
		const reversed = and(italian, eq(literal(2), position));
		const compare = eq(
			tableColumn(table.id, table.columns[1].id),
			literal("C"),
		);
		for (const steps of [
			[second, second],
			[isSecond, isSecond],
			[reversed, italian, second],
			[second, and(isSecond, compare)],
			[isSecond, italian, ifExpr(isSecond, compare, isSecond)],
		]) {
			doc = villageWhere(doc, [...prefix, ...steps]);
			expect(await verdicts(doc, table, source)).toMatchObject(clean);
		}
		for (const steps of [
			[second, first],
			[isSecond, italian, isFirst],
			[reversed, ifExpr(isFirst, italian, compare), first],
		]) {
			doc = villageWhere(doc, [...prefix, ...steps]);
			const blank = await verdicts(doc, table, source);
			expect(blank).toMatchObject(unverified);
			for (const details of [blank.details[0], blank.workerDetails[0]])
				expect(details).toMatchObject({
					columnId: code.id,
					offendingRowPositions: "3",
				});
		}
		// A later unreachable position cannot hide a failed scalar read
		// on the candidate that reached the preceding filter.
		doc = villageWhere(doc, [...prefix, second, compare, second]);
		const failed = await verdicts(doc, table, source);
		expect(failed).toMatchObject(unverified);
		for (const details of [failed.details[0], failed.workerDetails[0]])
			expect(details).toMatchObject({
				role: "filter",
				offendingRowPositions: "2,3",
			});
	});

	it("bounds work across a wide rank interval without hiding a possible failure", async () => {
		let { doc, table, source, answer, device, district, code } =
			localizedFilter(["X", "Y", "Z"]);
		const alias = table.columns[1].id;
		const count = 128;
		const rows = Array.from({ length: count }, (_, i) => ({
			...source[0],
			id: wireRow(table, `uncertain-rank-${i}`, { value: String(i) }).id,
			values: {
				...source[0].values,
				[code.id]: String(i),
				[district.id]: i && i < count - 1 ? "IT" : "fixed",
			},
			occurrences: {
				...source[0].occurrences,
				[alias]:
					source[0].occurrences?.[alias]?.slice(0, i === count - 1 ? 2 : 1) ??
					[],
			},
		}));
		const italian = eq(answer, literal("it"));
		// When the middle rows disappear, the last row is second.
		doc = villageWhere(doc, [
			italian,
			ifExpr(
				eq(tableColumn(table.id, district.id), literal("IT")),
				device,
				italian,
			),
			and(
				eq({ kind: "call", fn: "position", args: [] }, literal(2)),
				eq(tableColumn(table.id, alias), literal("C")),
			),
		]);
		const result = await verdicts(doc, table, rows);
		expect(result).toMatchObject(unverified);
		for (const details of [result.details[0], result.workerDetails[0]])
			expect(details).toMatchObject({
				role: "filter",
				offendingRowPositions: String(count),
			});
		const meter = new WorkMeter({ limit: Number.POSITIVE_INFINITY });
		underMeter(meter, () =>
			lookupSelectSourceRowFindings(doc, {
				...context(table),
				rowsByTable: new Map([[table.id, rows]]),
			}),
		);
		expect(meter.byKind.visit).toBeLessThan(count * 16);
	});

	it.each(["finite", "constrained"])(
		"checks every leading indexed operand before an empty match can discard rows (%s)",
		async (domain) => {
			let { doc, table, source, answer, code } =
				domain === "finite"
					? localizedFilter(["X", "Y", "Z"])
					: constrainedChoices();
			code.index = "indexed";
			const key = tableColumn(table.id, code.id);
			const missing = eq(key, literal("missing"));
			// For example, "[[[[" is four characters but not a valid Java pattern.
			const replacement: Expression = {
				kind: "call",
				fn: "replace",
				args: [term(literal("x")), term(answer), term(literal("y"))],
			};
			const byAnswer = eq(key, replacement);
			const day = eq({ kind: "today" }, { kind: "today" });
			doc = villageWhere(doc, [missing, byAnswer, day]);
			expect(await verdicts(doc, table, source)).toMatchObject(unverified);
			doc = villageWhere(doc, [
				or(missing, eq(key, literal("other"))),
				byAnswer,
				day,
			]);
			expect(await verdicts(doc, table, source)).toMatchObject(clean);
			for (const last of [byAnswer, neq(key, replacement)]) {
				doc = villageWhere(doc, [missing, last]);
				const result = await verdicts(doc, table, source);
				expect(result).toMatchObject(unverified);
				for (const details of [result.details[0], result.workerDetails[0]])
					expect(details).toMatchObject({
						role: "filter",
						offendingRowPositions: "1,2,3",
					});
			}
			// An ordinal or unindexed condition ends the storage query.
			const ordinary = eq(
				tableColumn(table.id, table.columns[2].id),
				literal("missing"),
			);
			for (const before of [
				[missing, term(literal(1))],
				[missing, ordinary],
				[ordinary],
				[term(literal(4))],
			]) {
				doc = villageWhere(doc, [...before, byAnswer]);
				expect(await verdicts(doc, table, source)).toMatchObject(clean);
			}
			delete code.index;
			doc = villageWhere(doc, [missing, byAnswer]);
			expect(await verdicts(doc, table, source)).toMatchObject(clean);
		},
	);

	it("visits ties in record order when one saved option emits an indexed equality", async () => {
		let { doc, table, code, district, source } = localizedFilter([
			"Z",
			"Z",
			"A",
		]);
		code.index = district.index = "indexed";
		code.wireName = "a";
		district.wireName = "b";
		for (const row of source) row.values[district.id] = "fr";
		const french: Choice = {
			kind: "choice",
			field: testUuid("unlisted-language"),
			options: [testUuid("unlisted-fr")],
		};
		const left = term(tableColumn(table.id, district.id));
		const firstTwo: Expression = {
			kind: "lte",
			left: { kind: "call", fn: "position", args: [] },
			right: term(literal(2)),
		};
		doc = villageWhere(doc, [eq(left, french), firstTwo]);
		expect(await verdicts(doc, table, source)).toMatchObject(duplicateValue);
		doc = villageWhere(doc, [
			or(eq(left, french), eq(left, literal("en"))),
			firstTwo,
		]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
	});

	it("keeps indexed selection probes eager and evaluates their matches per row", async () => {
		let { doc, table, source, answer, code } = localizedFilter(["X", "Y", "Z"]);
		code.index = "indexed";
		const key = tableColumn(table.id, code.id);
		const missing = eq(key, literal("missing"));
		const selectedAtPosition: Expression = {
			kind: "call",
			fn: "is-selected",
			args: [
				{
					kind: "call",
					fn: "string",
					args: [{ kind: "call", fn: "position", args: [] }],
				},
				term(key),
			],
		};
		doc = villageWhere(doc, [selectedAtPosition]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		doc = villageWhere(doc, [
			missing,
			{
				kind: "call",
				fn: "is-selected",
				args: [
					{ kind: "call", fn: "upper-case", args: [term(literal("i"))] },
					term(key),
				],
			},
		]);
		expect(await verdicts(doc, table, source)).toMatchObject(clean);
		const invalid = eq(key, {
			kind: "call",
			fn: "selected-at",
			args: [term(answer), term(literal(1))],
		});
		const selected: Expression = {
			kind: "multi-select-contains",
			property: term(answer),
			values: [term(key)],
			quantifier: "any",
		};
		const alias: Expression = {
			kind: "call",
			fn: "is-selected",
			args: [term(answer), term(key)],
		};
		for (const before of [[missing], [missing, selected], [missing, alias]]) {
			doc = villageWhere(doc, [...before, invalid]);
			const result = await verdicts(doc, table, source);
			expect(result).toMatchObject({
				ordinary: [["LOOKUP_CHOICE_FILTER_INVALID_PATH", undefined]],
				streamed: ["invalid-filter-path"],
			});
			for (const details of [result.details[0], result.workerDetails[0]])
				expect(details).toMatchObject({
					role: "filter",
					offendingRowPositions: "1,2,3",
				});
		}
		// The fixture cannot consume a selected() profile. Its normal
		// row test still excludes all three codes before the invalid read.
		for (const guard of [selected, alias]) {
			doc = villageWhere(doc, [guard, term(literal(1)), invalid]);
			expect(await verdicts(doc, table, source)).toMatchObject(clean);
		}
	});

	it.each(["i", "x"])(
		"checks relative reads at the question before an empty indexed result (%s)",
		async (letter) => {
			let { doc, table, source, code, district } = localizedFilter([
				"X",
				"Y",
				"Z",
			]);
			code.index = "indexed";
			const key = tableColumn(table.id, code.id);
			doc = villageWhere(doc, [
				eq(key, literal("missing")),
				{
					kind: "call",
					fn: "is-selected",
					args: [
						{
							kind: "call",
							fn: "substring-before",
							args: [
								{
									kind: "call",
									fn: "upper-case",
									args: [term(literal(letter))],
								},
								term(tableColumn(table.id, district.id)),
							],
						},
						term(key),
					],
				},
			]);
			expect(await verdicts(doc, table, source)).toMatchObject(
				letter === "i"
					? unverified
					: {
							ordinary: [["LOOKUP_CHOICE_FILTER_INVALID_PATH", undefined]],
							streamed: ["invalid-filter-path"],
						},
			);
		},
	);

	it.each(["search", "repeat"])(
		"keeps fixture-only positions without a form answer in a %s",
		async (owner) => {
			const { table, source, code, district } = localizedFilter(["", "Y", ""]);
			let where: Expression[] = [
				term(literal(2)),
				eq(
					{ kind: "call", fn: "upper-case", args: [term(literal("i"))] },
					literal("I"),
				),
			];
			/** The choices, filtered by `where` as it stands when a document is built. */
			const options = (): QueriedOptionsSource => ({
				kind: "query",
				rows: { kind: "table-rows", tableId: table.id, where },
				rowValue: term(tableColumn(table.id, code.id)),
				rowLabel: term(tableColumn(table.id, district.id)),
			});
			const searchDoc = () =>
				buildDoc({
					caseTypes: [
						{
							name: "patient",
							properties: [{ name: "status", label: proseText("Status") }],
						},
					],
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							caseListMenuItem: {},
							caseListConfig: {
								...caseListConfig([{ field: "case_name", header: "Name" }]),
								searchInputs: [
									simpleSearchInputDef(
										testUuid("search-village"),
										"status",
										"Status",
										"select",
										"status",
										{ options: { ...options(), tableId: table.id } },
									),
								],
							},
						},
					],
				});
			const ownerDoc = () =>
				owner === "search"
					? searchDoc()
					: buildDoc({
							modules: [
								{
									name: "Visits",
									forms: [
										{
											name: "Visit",
											type: "survey",
											fields: [
												f({
													kind: "repeat",
													id: "roster",
													children: [
														f({
															kind: "single_select",
															id: "village",
															optionsSource: options(),
														}),
													],
												}),
											],
										},
									],
								},
							],
						});
			const doc = ownerDoc();
			expect(await verdicts(doc, table, source)).toMatchObject(clean);
			source[1].values[code.id] = "";
			const result = await verdicts(doc, table, source);
			expect(result).toMatchObject(unverified);
			for (const details of [result.details[0], result.workerDetails[0]])
				expect(details).toMatchObject({
					columnId: code.id,
					offendingRowPositions: "2",
				});
			code.index = "indexed";
			const key = tableColumn(table.id, code.id);
			where = [
				eq(key, literal("missing")),
				{
					kind: "call",
					fn: "is-selected",
					args: [
						{
							kind: "call",
							fn: "substring-before",
							args: [
								{
									kind: "call",
									fn: "upper-case",
									args: [term(literal("i"))],
								},
								{
									kind: "call",
									fn: "string",
									args: [{ kind: "call", fn: "position", args: [] }],
								},
							],
						},
						term(key),
					],
				},
			];
			expect(await verdicts(ownerDoc(), table, source)).toMatchObject(
				owner === "search" ? unverified : clean,
			);
			if (owner === "search") {
				// Record rules can also spell the leading indexed equality
				// as a one-value list, even below a logical wrapper.
				code.wireName = "a";
				district.wireName = "b";
				district.index = "indexed";
				for (const [i, row] of source.entries()) {
					row.values[code.id] = i === 2 ? "A" : "Z";
					row.values[district.id] = "fr";
				}
				const one: Expression = {
					kind: "in",
					left: term(tableColumn(table.id, district.id)),
					values: [literal("fr")],
				};
				const firstTwo: Expression = {
					kind: "lte",
					left: { kind: "call", fn: "position", args: [] },
					right: term(literal(2)),
				};
				where = [{ kind: "and", clauses: [one] }, firstTwo];
				expect(await verdicts(searchDoc(), table, source)).toMatchObject({
					ordinary: [["LOOKUP_SEARCH_ANDROID_DUPLICATE", undefined]],
					streamed: ["android-spinner-duplicate"],
				});
				where = [{ ...one, values: [literal("fr"), literal("en")] }, firstTwo];
				expect(await verdicts(searchDoc(), table, source)).toMatchObject(clean);
			}
		},
	);

	it.each([0, 2])(
		"keeps a definite collision when a different row at index %i depends on the device",
		async (at) => {
			let { doc, table, source, code, district, device, answer } =
				localizedFilter(["X", "X", "X"]);
			source[at].values[code.id] = "Y";
			const italian = eq(answer, literal("it"));
			const here = eq(
				tableColumn(table.id, district.id),
				literal(at === 0 ? "IT" : "FR"),
			);
			doc = villageWhere(doc, [italian, ifExpr(here, device, italian)]);
			expect(await verdicts(doc, table, source)).toMatchObject(duplicateValue);
			// A collision involving the uncertain row still needs the device.
			source[1].values[code.id] = "Y";
			expect(await verdicts(doc, table, source)).toMatchObject(unverified);
			for (const row of source) row.values[code.id] = "X";
			const mixed = await verdicts(doc, table, source);
			expect(mixed).toMatchObject({
				ordinary: [...duplicateValue.ordinary, ...unverified.ordinary],
				streamed: [...duplicateValue.streamed, ...unverified.streamed],
			});
			for (const details of [mixed.details, mixed.workerDetails]) {
				expect(details[0]).toMatchObject({
					offendingRowCount: "2",
					offendingRowPositions: at === 0 ? "2,3" : "1,2",
				});
				expect(details[1]).toMatchObject({
					offendingRowCount: "3",
					offendingRowPositions: "1,2,3",
				});
			}
			// A possible blank can also be encountered before the worker
			// finds the two definite duplicate values.
			source[at].values[code.id] = "";
			const blank = await verdicts(doc, table, source);
			expect(blank).toMatchObject({
				ordinary: [...duplicateValue.ordinary, ...unverified.ordinary],
				streamed: [...duplicateValue.streamed, ...unverified.streamed],
			});
			for (const details of [blank.details, blank.workerDetails]) {
				expect(details[0]).toMatchObject({
					offendingRowPositions: at === 0 ? "2,3" : "1,2",
				});
				expect(details[1]).toMatchObject({
					offendingRowPositions: String(at + 1),
				});
			}
		},
	);

	it("counts all earlier and later definite witnesses only in the affected groups", async () => {
		let { doc, table, source, code, district, device, answer } =
			localizedFilter(["X", "X", "X"]);
		const italian = eq(answer, literal("it"));
		doc = villageWhere(doc, [
			italian,
			ifExpr(
				eq(tableColumn(table.id, district.id), literal("check")),
				device,
				italian,
			),
		]);
		// X gains a possible row late, Y starts with one, and Z has
		// no possible rows. A representative need only be read once
		// per certainty for each new row of the same code.
		const rows = Array.from({ length: 240 }, (_, i) => ({
			...source[0],
			id: wireRow(table, `mixed-${i}`, { value: String(i) }).id,
			values: {
				...source[0].values,
				[code.id]: i < 120 ? "X" : i < 180 ? "Y" : "Z",
				[district.id]: [60, 119, 120, 150].includes(i) ? "check" : "fixed",
			},
		}));
		const result = await verdicts(doc, table, rows);
		expect(result).toMatchObject({
			ordinary: [...duplicateValue.ordinary, ...unverified.ordinary],
			streamed: [...duplicateValue.streamed, ...unverified.streamed],
		});
		for (const details of [result.details, result.workerDetails]) {
			expect(details[0]).toMatchObject({
				offendingRowCount: "236",
				offendingRowPositions: "1,2,3,4,5",
			});
			expect(details[1]).toMatchObject({
				offendingRowCount: "180",
				offendingRowPositions: "1,2,3,4,5",
			});
		}
		expect(result.passes).toBeLessThanOrEqual(4);
		expect(result.reopens).toBeLessThanOrEqual(2 * rows.length);
	});

	it("reads each alternating external alias and verifies each colliding pair a bounded number of times", async () => {
		const before = ["first", "second"].map((id) =>
			f({
				kind: "single_select",
				uuid: testUuid(id),
				id,
				optionsSource: {
					kind: "inline",
					options: Array.from({ length: 100 }, (_, n) => ({
						uuid: testUuid(`${id}-${n}`),
						label: proseText(`Choice ${n}`),
						value: `c${n}`,
					})),
				},
			}),
		);
		const aliased = aliases(
			undefined,
			"value",
			undefined,
			undefined,
			true,
			before,
		);
		const { table, rows } = aliased;
		const pickSecond = and(
			neq(formField(testUuid("first")), literal("c1")),
			neq(formField(testUuid("second")), literal("c1")),
			eq(formField(testUuid("preferred-language")), literal("fr")),
		);
		const doc = editChoice(aliased.doc, "village", (village) => {
			aliasIn(village, "rowValue").where = [
				ifExpr(pickSecond, term(literal(2)), term(literal(1))),
			];
		});
		expect(runValidation(doc, context(table))).toEqual([]);
		// The last row duplicates the first row for alias 1 and the
		// second row for alias 2. The inline values disagree by design.
		const codes = [
			["A", "B"],
			["C", "D"],
			["A", "D"],
		];
		let reads = 0;
		const source = rows.map<WorkerChoiceRow>((row, i) => ({
			row,
			read({ slot }) {
				if (slot.kind !== "occurrence") return;
				reads++;
				const code = codes[i][slot.index];
				return (async function* () {
					yield Buffer.from(code);
				})();
			},
		}));
		let passes = 0;
		let reopens = 0;
		const result = await verifyWorkerChoices(
			doc,
			table,
			async function* () {
				passes++;
				yield* source;
			},
			{
				workerBinding: "alternating aliases",
				reopenRow: async (position) => {
					reopens++;
					return source[position - 1];
				},
			},
		);
		expect(result.issues).toMatchObject([
			{ kind: "duplicate", firstPositions: [1, 2, 3] },
		]);
		expect(passes).toBeLessThanOrEqual(3);
		expect(reopens).toBe(2);
		expect(reads).toBeLessThanOrEqual(24);
	}, 30_000);

	it("separates projected codes by answer and bounds reads when a device can change the filter", async () => {
		let { doc, table, rows, language } = manyAliases("value", 3);
		const alias = table.columns[1].id;
		doc = villageWhere(doc, [
			ifExpr(
				eq(formField(language), literal("en")),
				eq(
					{ kind: "call", fn: "upper-case", args: [term(literal("i"))] },
					literal("IT"),
				),
				eq(literal("yes"), literal("yes")),
			),
		]);
		// English offers A, B and French offers B, A. The same code
		// on different rows cannot collide across two assignments.
		const source = rows.map((row, i) => ({
			...row,
			occurrences: {
				[alias]: [
					["A", "B"],
					["B", "A"],
					["C", "D"],
				][i].map((text) => ({ text, properties: {} })),
			},
		}));
		const result = await verdicts(doc, table, source);
		expect(result).toMatchObject(clean);
		expect(result.passes).toBeLessThanOrEqual(4);
		source[1].occurrences[alias][1].text = "B";
		const conflict = await verdicts(doc, table, source);
		expect(conflict).toMatchObject(duplicateValue);
		expect(conflict.passes).toBeLessThanOrEqual(4);
	});

	it.each(["sort", "filter", "label", "value"] as const)(
		"reports a failing %s independently of later locale-sensitive expressions and other columns",
		async (slot) => {
			const aliased = aliases(
				undefined,
				"label",
				slot === "label" ? ["0", "0", "2"] : undefined,
			);
			const { table, rows } = aliased;
			const village = Object.values(aliased.doc.fields).find(
				(field) => field.id === "village",
			);
			if (
				village?.kind !== "single_select" ||
				village.optionsSource.kind !== "query" ||
				village.optionsSource.rows.kind !== "table-rows" ||
				village.optionsSource.rowLabel.kind !== "filtered-nodes"
			)
				throw new Error("Missing the village query.");
			const invalid = eq(
				{
					kind: "call",
					fn: "selected-at",
					args: [
						term(formField(testUuid("unlisted-language"))),
						term(literal(1)),
					],
				},
				literal("fr"),
			);
			const uncertain = eq(
				{ kind: "call", fn: "upper-case", args: [term(literal("i"))] },
				literal("İ"),
			);
			const failed = and(invalid, uncertain);
			const column: Expression = {
				kind: "filtered-nodes",
				of: term(
					tableColumn(table.id, table.columns[slot === "sort" ? 2 : 0].id),
				),
				where: [failed],
			};
			let doc = editChoice(aliased.doc, "village", (village) => {
				const query = queryOf(village);
				if (slot === "sort") query.rowSort = column;
				else if (slot === "filter") rowsOf(village).where = [failed];
				else if (slot === "label")
					aliasIn(village, "rowLabel").where = [failed];
				else {
					query.rowValue = column;
					aliasIn(village, "rowLabel").where = [
						ifExpr(uncertain, term(literal(1)), term(literal(2))),
					];
				}
			});
			const other =
				slot === "label"
					? duplicateValue
					: slot === "value"
						? unverified
						: clean;
			const result = await verdicts(doc, table, rows);
			expect(result).toMatchObject({
				ordinary: [
					["LOOKUP_CHOICE_FILTER_INVALID_PATH", undefined],
					...other.ordinary,
				],
				streamed: ["invalid-filter-path", ...other.streamed],
			});
			if (slot === "filter") {
				for (const details of [result.details[0], result.workerDetails[0]]) {
					expect(details).toMatchObject({ role: "filter" });
					expect(details).not.toHaveProperty("columnId");
					expect(details).not.toHaveProperty("memberId");
				}
				// With an unresolved display condition the filter might
				// never run. Keep the refusal qualified on both surfaces.
				const possible = await verdicts(
					editChoice(doc, "village", (village) => {
						village.relevant = uncertain;
					}),
					table,
					rows,
				);
				expect(possible).toMatchObject(unverified);
				expect(possible.details[0]).toMatchObject({ role: "filter" });
				expect(possible.workerDetails[0]).toMatchObject({ role: "filter" });
			} else {
				const target = {
					role: slot,
					columnId:
						table.columns[slot === "sort" ? 2 : slot === "label" ? 1 : 0].id,
				};
				expect(result.details[0]).toMatchObject(target);
				expect(result.workerDetails[0]).toMatchObject(target);
				expect(result.messages[0]).toContain("sort order");
			}
			if (slot === "sort" || slot === "filter") {
				// The other order stops before the failing call on some
				// devices. Even a unique code and one sort slot cannot
				// prove the worker can run the predicate.
				const reversed = and(uncertain, invalid);
				doc = editChoice(doc, "village", (village) => {
					const query = queryOf(village);
					if (slot === "sort") query.rowSort = { ...column, where: [reversed] };
					else {
						query.rowLabel = term(tableColumn(table.id, table.columns[2].id));
						rowsOf(village).where = [reversed];
					}
				});
				expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
				if (slot === "filter") {
					const code = table.columns[0].id;
					rows[1].values[code] = rows[0].values[code];
					const possible = await verdicts(doc, table, rows);
					expect(possible).toMatchObject({
						ordinary: [...unverified.ordinary, ...unverified.ordinary],
						streamed: [...unverified.streamed, ...unverified.streamed],
					});
					for (const details of [possible.details, possible.workerDetails]) {
						expect(details[0]).toMatchObject({ role: "filter" });
						expect(details[0]).not.toHaveProperty("columnId");
						expect(details[1]).toMatchObject({ columnId: code });
					}
				}
			}
			if (slot === "value") {
				const target = {
					tableName: table.name,
					columnId: table.columns[1].id,
					columnLabel: table.columns[1].label,
				};
				expect(result.details[1]).toMatchObject(target);
				expect(result.workerDetails[1]).toMatchObject(target);
			}
		},
	);

	it("retries only the language whose filter needs the worker's zone", async () => {
		const aliased = aliases(undefined, "value");
		const { table, rows } = aliased;
		const doc = villageWhere(aliased.doc, [
			ifExpr(
				eq(formField(testUuid("unlisted-language")), literal("en")),
				eq(
					{ kind: "call", fn: "number", args: [term(literal("2026-01-01"))] },
					literal(20453),
				),
				eq(literal("yes"), literal("yes")),
			),
		]);
		expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
	});

	it.each(["selected-at", "substr"] as const)(
		"reports invalid %s arguments in both a filter and a saved value",
		async (fn) => {
			for (const slot of ["filter", "value"]) {
				const aliased = aliases(undefined, "value", undefined, undefined, true);
				const { table, rows } = aliased;
				const village = Object.values(aliased.doc.fields).find(
					(field) => field.id === "village",
				);
				if (
					village?.kind !== "single_select" ||
					village.optionsSource.kind !== "query" ||
					village.optionsSource.rows.kind !== "table-rows" ||
					village.optionsSource.rowValue.kind !== "filtered-nodes"
				)
					throw new Error("Missing the village query.");
				const answer = term(formField(testUuid("preferred-language")));
				const invalid = eq(
					{
						kind: "call",
						fn,
						args:
							fn === "selected-at"
								? [answer, term(literal(1))]
								: [
										answer,
										term(literal(0)),
										{ kind: "negate", value: term(literal(3)) },
									],
					},
					literal("fr"),
				);
				let doc = editChoice(aliased.doc, "village", (village) => {
					if (slot === "filter") rowsOf(village).where = [invalid];
					else
						aliasIn(village, "rowValue").where = [
							ifExpr(invalid, term(literal(2)), term(literal(1))),
						];
				});
				const refused = {
					ordinary: [["LOOKUP_CHOICE_FILTER_INVALID_PATH", undefined]],
					streamed: ["invalid-filter-path"],
				};
				expect(await verdicts(doc, table, rows), slot).toMatchObject(refused);
				const uncertain = eq(
					{ kind: "call", fn: "upper-case", args: [term(literal("i"))] },
					literal("İ"),
				);
				if (slot === "filter") {
					// The filter fails before the label or saved value runs.
					doc = editChoice(doc, "village", (village) => {
						aliasIn(village, "rowValue").where = [
							ifExpr(uncertain, term(literal(2)), term(literal(1))),
						];
					});
					expect(
						await verdicts(doc, table, rows),
						"uncertain value",
					).toMatchObject(refused);
				} else {
					// Only reaching a row can expose the bad saved value.
					doc = villageWhere(doc, [uncertain]);
					expect(
						await verdicts(doc, table, rows),
						"uncertain filter",
					).toMatchObject(unverified);
					doc = villageWhere(doc, [eq(literal("no"), literal("yes"))]);
					expect(
						await verdicts(doc, table, rows),
						"excluded row",
					).toMatchObject(clean);
				}
			}
		},
	);

	it("propagates a failed fixture read while checking an alias", async () => {
		const { doc, table, rows } = aliases(undefined, "value");
		const failure = new RangeError("The fixture slot could not be opened.");
		const source = rows.map((row) => ({
			row,
			read: () => {
				throw failure;
			},
		}));
		await expect(
			verifyWorkerChoices(
				doc,
				table,
				async function* () {
					yield* source;
				},
				{
					workerBinding: "served fixture",
					reopenRow: async (position) => source[position - 1],
				},
			),
		).rejects.toBe(failure);
	});

	it("still checks the table has rows when no entry can show the projected question", async () => {
		const aliased = aliases(undefined, "value", undefined, "same", true);
		const { table, rows } = aliased;
		const pick = formField(testUuid("pick-language"));
		const doc = editChoice(aliased.doc, "village", (village) => {
			village.relevant = and(eq(pick, literal("yes")), eq(pick, literal("no")));
		});
		expect(await verdicts(doc, table, [])).toMatchObject({
			ordinary: [["LOOKUP_SELECT_SOURCE_EMPTY", undefined]],
			streamed: ["empty-source"],
		});
		expect(await verdicts(doc, table, rows)).toMatchObject(clean);
	});

	it.each(["same", "opposite"] as const)(
		"omits hidden nodes from the sum that picks an alias (%s)",
		async (branch) => {
			const aliased = aliases(undefined, "value", undefined, branch);
			const { table, rows } = aliased;
			const hidden = eq(
				{
					kind: "call",
					fn: "sum",
					args: [term(formField(testUuid("unlisted-language")))],
				},
				literal(0),
			);
			const doc = editChoice(aliased.doc, "village", (village) => {
				aliasIn(village, "rowValue").where = [
					ifExpr(hidden, term(literal(2)), term(literal(1))),
				];
			});
			expect(await verdicts(doc, table, rows)).toMatchObject(
				branch === "same" ? clean : duplicateValue,
			);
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
function cascade(
	options: number,
	values: readonly string[],
	coupled = false,
	before: ReturnType<typeof f>[] = [],
) {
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
							...before,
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
	it("checks an entire indexed prefix before grouping independent cascade answers", async () => {
		const built = cascade(30, ["X", "X", "X", "X"]);
		const { table, rows } = built;
		expect(rows.length * 31 ** 3).toBeGreaterThan(CHOICE_ANSWER_CHECK_LIMIT);
		const [value, label, region] = table.columns;
		const key = tableColumn(table.id, value.id);
		const state = formField(testUuid("cascade-state"));
		const selected: Expression = {
			kind: "multi-select-contains",
			property: term(state),
			values: [term(key)],
			quantifier: "any",
		};
		const invalid = eq(key, {
			kind: "call",
			fn: "selected-at",
			args: [term(state), term(literal(1))],
		});
		const independent = ["kind", "area"].map((name) => {
			const field = testUuid(`cascade-${name}`);
			return eq(formField(field), {
				kind: "choice",
				field,
				options: [testUuid(`cascade-${name}-0`)],
			});
		});
		/** The document with the facility question choosing the rows `where` keeps. */
		const facilityWhere = (where: Expression[]) =>
			editChoice(built.doc, "facility", (question) => {
				question.optionsSource = {
					kind: "query",
					rows: { kind: "table-rows", tableId: table.id, where },
					rowLabel: term(tableColumn(table.id, label.id)),
					rowValue: term(key),
				};
			});
		let doc = facilityWhere([selected, invalid, ...independent]);
		// No state contains X. Only a leading storage query reads the
		// second operand before it knows that selected() will be false.
		expect(await verdicts(doc, table, rows)).toMatchObject(clean);
		value.index = "indexed";
		const alias: Expression = {
			kind: "call",
			fn: "is-selected",
			args: [term(state), term(key)],
		};
		for (const selection of [selected, alias]) {
			doc = facilityWhere([selection, invalid, ...independent]);
			const result = await verdicts(doc, table, rows);
			expect(result).toMatchObject({
				ordinary: [["LOOKUP_CHOICE_FILTER_INVALID_PATH", undefined]],
				streamed: ["invalid-filter-path"],
			});
			for (const details of [result.details[0], result.workerDetails[0]])
				expect(details).toMatchObject({
					role: "filter",
					offendingRowPositions: "1,2,3,4",
				});
		}
		// An ordinary step ends the storage query. Independent answers
		// still fit the work limit when the prefix itself is safe.
		doc = facilityWhere([
			selected,
			eq(tableColumn(table.id, region.id), literal("s1")),
			invalid,
			...independent,
		]);
		expect(await verdicts(doc, table, rows)).toMatchObject(clean);
		for (const selection of [selected, alias]) {
			doc = facilityWhere([selection, eq(key, state), ...independent]);
			expect(await verdicts(doc, table, rows)).toMatchObject(clean);
		}
		for (const row of rows) row.values[value.id] = "s1";
		expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
	});

	it("keeps a standalone answer or ordinal as a predicate after an index", async () => {
		const built = cascade(2, ["s1", "s1"]);
		const { table, rows } = built;
		const [value, label] = table.columns;
		value.index = "indexed";
		const key = tableColumn(table.id, value.id);
		const state = formField(testUuid("cascade-state"));
		for (const single of [term(state), term(literal(2))]) {
			const doc = editChoice(built.doc, "facility", (question) => {
				question.optionsSource = {
					kind: "query",
					rows: {
						kind: "table-rows",
						tableId: table.id,
						where: [
							eq(key, state),
							single,
							eq(formField(testUuid("cascade-area")), literal("a1")),
						],
					},
					rowLabel: term(tableColumn(table.id, label.id)),
					rowValue: term(key),
				};
			});
			expect(await verdicts(doc, table, rows)).toMatchObject(clean);
		}
	});

	it("retains boolean coercion when a question is the only conjunct in an independent group", async () => {
		const built = cascade(2, ["X", "X"]);
		const { table, rows } = built;
		const [value, label, , kind] = table.columns;
		const state = formField(testUuid("cascade-state"));
		const selectedArea = eq(formField(testUuid("cascade-area")), literal("a1"));
		let doc = editChoice(built.doc, "facility", (question) => {
			question.optionsSource = {
				kind: "query",
				rows: {
					kind: "table-rows",
					tableId: table.id,
					where: [
						and(
							term(state),
							eq(
								tableColumn(table.id, kind.id),
								formField(testUuid("cascade-kind")),
							),
						),
					],
				},
				rowLabel: term(tableColumn(table.id, label.id)),
				rowValue: term(tableColumn(table.id, value.id)),
			};
		});
		expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
		doc = editChoice(doc, "facility", (question) => {
			question.relevant = and(eq(state, literal("s1")), selectedArea);
		});
		expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
		doc = editChoice(doc, "facility", (question) => {
			question.relevant = and(eq(state, literal("")), selectedArea);
		});
		expect(await verdicts(doc, table, rows)).toMatchObject(clean);
	});
	it("groups the independent clauses of a normalized cascade without a display condition", async () => {
		const built = cascade(30, ["X", "Y"]);
		const { table, rows } = built;
		const question = Object.values(built.doc.fields).find(
			(field) => field.id === "facility",
		);
		if (
			question?.kind !== "single_select" ||
			question.optionsSource.kind !== "lookup" ||
			question.optionsSource.filter?.kind !== "and"
		)
			throw new Error("Missing the facility filter.");
		const [value, label, region] = table.columns;
		const [, kind, area] = question.optionsSource.filter.clauses;
		const state = formField(testUuid("cascade-state"));
		const byState = or(
			eq(tableColumn(table.id, region.id), state),
			eq(
				{ kind: "call", fn: "normalize-space", args: [term(state)] },
				literal(""),
			),
		);
		const doc = editChoice(built.doc, "facility", (question) => {
			question.optionsSource = {
				kind: "query",
				rows: {
					kind: "table-rows",
					tableId: table.id,
					where: [and(byState, kind, area)],
				},
				rowLabel: term(tableColumn(table.id, label.id)),
				rowValue: term(tableColumn(table.id, value.id)),
			};
		});
		const result = await verdicts(doc, table, rows);
		expect(result).toMatchObject(clean);
		expect(result.passes).toBeLessThanOrEqual(3);
	});

	it.each(["direct", "normalized"] as const)(
		"streams one grouped cascade when a display condition reads the %s answer",
		async (display) => {
			const direct = display === "direct";
			const built = cascade(30, ["X", direct ? "Y" : "X"]);
			const { table, rows } = built;
			const state = term(formField(testUuid("cascade-state")));
			const doc = editChoice(built.doc, "facility", (question) => {
				question.relevant = neq(
					direct
						? state
						: { kind: "call", fn: "normalize-space", args: [state] },
					literal(""),
				);
			});
			expect(runValidation(doc, context(table))).toEqual([]);
			let passes = 0;
			const result = await verifyWorkerChoices(
				doc,
				table,
				async function* () {
					// Allow a count, the fixture shape and the row scan. Fail
					// before a regression can open 30 × 31 × 31 streams.
					passes++;
					expect(passes).toBeLessThanOrEqual(3);
					for (const row of rows) yield { row };
				},
				{
					workerBinding: "served fixture",
					reopenRow: async (p) => ({ row: rows[p - 1] }),
				},
			);
			expect(result.rows).toBe(2);
			expect(result.issues.map((e) => e.kind)).toEqual(
				direct ? [] : ["duplicate"],
			);
		},
	);

	it.each(["equality", "ordinal", "fixture", "finite"] as const)(
		"retains the %s filter when visibility exceeds the answer limit",
		async (filter) => {
			const district = testUuid("cascade-district");
			const built = cascade(46, ["X", "X"], false, [
				f({ kind: "text", id: "district", uuid: district }),
			]);
			const { table, rows } = built;
			const state = formField(testUuid("cascade-state"));
			const [value, label, region] = table.columns;
			const cell = tableColumn(table.id, region.id);
			const predicates: Record<typeof filter, Expression> = {
				equality: eq(cell, formField(district)),
				ordinal: {
					kind: "call",
					fn: "number",
					args: [term(formField(district))],
				},
				fixture: or(eq(cell, literal("s1")), eq(cell, literal("s3"))),
				finite: or(eq(cell, state), eq(cell, literal("global"))),
			};
			const doc = editChoice(built.doc, "facility", (question) => {
				question.relevant = and(
					eq(state, literal("s1")),
					eq(formField(testUuid("cascade-kind")), literal("k1")),
					eq(formField(testUuid("cascade-area")), literal("a1")),
				);
				question.optionsSource = {
					kind: "query",
					rows: {
						kind: "table-rows",
						tableId: table.id,
						where: [predicates[filter]],
					},
					rowLabel: term(tableColumn(table.id, label.id)),
					rowValue: term(tableColumn(table.id, value.id)),
				};
			});
			// The two choices can never appear together. A position
			// always returns at most one row, even with a repeated code.
			rows[1].values[region.id] = "s2";
			expect(await verdicts(doc, table, rows)).toMatchObject(clean);
			// A real possible conflict still needs a qualified finding.
			if (filter === "ordinal") rows[1].values[label.id] = "";
			else rows[1].values[region.id] = "s1";
			expect(await verdicts(doc, table, rows)).toMatchObject(overLimit);
		},
	);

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

	it("keeps a display condition over too many combinations unverified", async () => {
		const built = cascade(46, ["same", "same"]);
		const { table, rows } = built;
		// The filter itself splits into three small, independent clauses.
		// Its question's condition still needs the three answers together.
		expect(47 ** 3).toBeGreaterThan(CHOICE_ANSWER_CHECK_LIMIT);
		const doc = editChoice(built.doc, "facility", (question) => {
			question.relevant = and(
				eq(formField(testUuid("cascade-state")), literal("s1")),
				eq(formField(testUuid("cascade-kind")), literal("k1")),
				eq(formField(testUuid("cascade-area")), literal("a1")),
			);
		});
		expect(await verdicts(doc, table, rows)).toMatchObject(overLimit);
	});

	it("reserves row work before evaluating display conditions for a fixture-only filter", async () => {
		const built = cascade(49, ["same", "same"]);
		const { table, rows } = built;
		const area = testUuid("cascade-area");
		const [value, label] = table.columns;
		const inState = eq(formField(testUuid("cascade-state")), literal("s1"));
		let doc = editDoc(built.doc, (doc) => {
			// 50 × 50 × 40 assignments fit only without the two row checks.
			const areaChoices = inlineOf(doc.fields[area]);
			areaChoices.options = areaChoices.options.slice(0, 39);
			const facility = choiceNamed(doc, "facility");
			facility.optionsSource = {
				kind: "query",
				rows: {
					kind: "table-rows",
					tableId: table.id,
					where: [
						eq(
							{ kind: "call", fn: "upper-case", args: [term(literal("a"))] },
							literal("A"),
						),
					],
				},
				rowValue: term(tableColumn(table.id, value.id)),
				rowLabel: term(tableColumn(table.id, label.id)),
			};
			facility.relevant = and(
				inState,
				eq(formField(testUuid("cascade-kind")), literal("k1")),
				eq(formField(area), literal("a1")),
			);
		});
		expect(50 * 50 * 40).toBe(CHOICE_ANSWER_CHECK_LIMIT);
		expect(await verdicts(doc, table, rows)).toMatchObject(overLimit);
		doc = editChoice(doc, "facility", (facility) => {
			facility.relevant = inState;
		});
		expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
	});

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
		const fixture = scoped("free text", "district");
		const { table } = fixture;
		// The scope's display condition now reads the free-text district.
		const districtField = Object.values(fixture.doc.fields).find(
			(f) => f.id === "district",
		);
		if (!districtField) throw new Error("Missing answers.");
		const doc = editChoice(fixture.doc, "scope", (scopeField) => {
			scopeField.relevant = eq(formField(districtField.uuid), literal("P"));
		});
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
 * reads and never both. A condition over a question of its own, which the
 * worker answers apart from the filter, can still let both rows show. */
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
		shape: "cascade" | "calculated" | "apart" | "unknown" | "nested",
		kind: "village" | "district",
		parentValue = "P",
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
		const enabled = testUuid("apart-enabled");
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
								...(shape === "nested"
									? [
											f({
												kind: "hidden",
												id: "enabled",
												uuid: enabled,
												calculate: eq(formField(scope), literal("village")),
											}),
										]
									: []),
								shape === "unknown"
									? f({ kind: "text", id: "has_district", uuid: gate })
									: shape === "calculated" || shape === "nested"
										? f({
												kind: "hidden",
												id: "has_district",
												uuid: gate,
												calculate: ifExpr(
													shape === "nested"
														? term(formField(enabled))
														: eq(formField(scope), literal("village")),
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
			wireRow(table, "a", {
				code: "X",
				name: "First",
				kind,
				parent: parentValue,
			}),
			wireRow(table, "b", {
				code: "X",
				name: "Second",
				kind,
				parent: parentValue,
			}),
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
	function sharedSwitch(
		regions: readonly [string, string],
		calculated = false,
	) {
		const table = wireTable("sites", [
			{ name: "code", type: "text" },
			{ name: "name", type: "text" },
			{ name: "region", type: "text" },
		]);
		const [code, name, region] = table.columns;
		const country = testUuid("switch-country");
		const regionA = testUuid("switch-region-a");
		const regionB = testUuid("switch-region-b");
		const first = testUuid("switch-first");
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
								...(calculated
									? [
											f({
												kind: "hidden",
												id: "first",
												uuid: first,
												calculate: term(formField(regionA)),
											}),
										]
									: []),
								f({
									kind: "single_select",
									id: "site",
									optionsSource: {
										kind: "lookup",
										tableId: table.id,
										valueColumnId: code.id,
										labelColumnId: name.id,
										filter: or(
											eq(
												tableColumn(table.id, region.id),
												formField(calculated ? first : regionA),
											),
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

	it.each(["cascade", "calculated", "nested"] as const)(
		"excludes a nonblank answer hidden by a %s and checks the blank in its place",
		async (shape) => {
			const excluded = cascade(shape, "district");
			expect(
				await verdicts(excluded.doc, excluded.table, excluded.rows),
			).toMatchObject(clean);
			const blank = cascade(shape, "district", "");
			expect(await verdicts(blank.doc, blank.table, blank.rows)).toMatchObject(
				duplicateValue,
			);
		},
	);

	it.each(["cascade", "calculated", "nested", "apart"] as const)(
		"names the duplicate a visible answer offers (%s)",
		async (shape) => {
			const { doc, table, rows } = cascade(
				shape,
				shape === "apart" ? "district" : "village",
			);
			expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
		},
	);

	it.each(["yes", "blank"] as const)(
		"checks whether an unfiltered question in a cascade can show (gate %s)",
		async (gate) => {
			const built = cascade("cascade", "district");
			const { table, rows } = built;
			const doc = editChoice(built.doc, "place", (place) => {
				delete lookupOf(place).filter;
				// The gate shows only for a village. For a district its blank
				// cannot equal yes, no matter what was answered previously.
				place.relevant = and(
					eq(formField(testUuid("apart-scope")), literal("district")),
					eq(
						formField(testUuid("apart-gate")),
						literal(gate === "yes" ? "yes" : ""),
					),
				);
			});
			expect(await verdicts(doc, table, rows)).toMatchObject(
				gate === "yes" ? clean : duplicateValue,
			);
		},
	);

	function siteQuery(
		table: LookupTableDefinition,
		predicate: Expression,
	): QueriedOptionsSource {
		const [code, label] = table.columns;
		return {
			kind: "query",
			rows: { kind: "table-rows", tableId: table.id, where: [predicate] },
			rowValue: term(tableColumn(table.id, code.id)),
			rowLabel: term(tableColumn(table.id, label.id)),
		};
	}

	it.each(["display", "filter"] as const)(
		"counts hidden nodes differently from visible blanks in a %s condition",
		async (slot) => {
			for (const country of ["A", "B"]) {
				const built = sharedSwitch(["r1", "r1"]);
				const { table, rows } = built;
				const pick = testUuid("switch-region-a");
				const branch = eq(
					formField(testUuid("switch-country")),
					literal(country),
				);
				const zero = eq(
					{ kind: "call", fn: "sum", args: [term(formField(pick))] },
					literal(0),
				);
				const doc = editDoc(built.doc, (doc) => {
					inlineOf(doc.fields[pick]).options = options(["1", "2"], "region_a");
					const site = choiceNamed(doc, "site");
					const lookup = lookupOf(site);
					if (slot === "filter") {
						site.relevant = branch;
						site.optionsSource = siteQuery(table, zero);
					} else {
						site.relevant = and(branch, zero);
						delete lookup.filter;
					}
				});
				expect(await verdicts(doc, table, rows), country).toMatchObject(
					country === "A" ? clean : duplicateValue,
				);
			}
		},
	);

	it("evaluates generated whitespace normalization and keeps user patterns and device casing uncertain", async () => {
		const built = sharedSwitch(["r1", "r1"]);
		const { table, rows } = built;
		const country = term(formField(testUuid("switch-country")));
		/** The document with the site's filter gone and `relevant` its display condition. */
		const shownWhen = (relevant: Expression) =>
			editChoice(built.doc, "site", (site) => {
				delete lookupOf(site).filter;
				site.relevant = relevant;
			});
		let doc = shownWhen(
			eq(
				{ kind: "call", fn: "normalize-space", args: [country] },
				literal("A"),
			),
		);
		expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
		const distinct = rows.map((row, i) => ({
			...row,
			values: { ...row.values, [table.columns[0].id]: String(i) },
		}));
		expect(await verdicts(doc, table, distinct)).toMatchObject(clean);
		doc = shownWhen(
			eq(
				{
					kind: "call",
					fn: "replace",
					args: [country, term(literal("A")), term(literal("X"))],
				},
				literal("X"),
			),
		);
		expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
		doc = shownWhen(
			eq(
				{ kind: "call", fn: "upper-case", args: [term(literal("i"))] },
				literal("İ"),
			),
		);
		expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
	});

	it("reports a position read from a hidden question as an invalid filter path", async () => {
		const built = sharedSwitch(["r1", "r1"]);
		const { table, rows } = built;
		let doc = editChoice(built.doc, "site", (site) => {
			lookupOf(site).filter = lt(
				{
					kind: "call",
					fn: "position",
					args: [term(formField(testUuid("switch-region-a")))],
				},
				literal(3),
			);
			site.relevant = eq(formField(testUuid("switch-country")), literal("B"));
		});
		expect(await verdicts(doc, table, rows)).toMatchObject({
			ordinary: [["LOOKUP_CHOICE_FILTER_INVALID_PATH", undefined]],
			streamed: ["invalid-filter-path"],
		});
		doc = editChoice(doc, "site", (site) => {
			site.relevant = eq(formField(testUuid("switch-country")), literal("A"));
		});
		expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
	});

	it.each(["free text", "device locale"] as const)(
		"keeps the region present when the site shares its display condition (%s)",
		async (source) => {
			const built = sharedSwitch(["r1", "r1"]);
			const { table, rows } = built;
			const country = built.doc.fields[testUuid("switch-country")];
			const region = built.doc.fields[testUuid("switch-region-a")];
			const site = Object.values(built.doc.fields).find(
				(field) => field.id === "site",
			);
			if (
				country?.kind !== "single_select" ||
				country.optionsSource.kind !== "inline" ||
				region?.kind !== "single_select" ||
				site?.kind !== "single_select" ||
				site.optionsSource.kind !== "lookup"
			)
				throw new Error("Missing the country, region or site.");
			const shown = () =>
				source === "free text"
					? eq(formField(country.uuid), literal("A"))
					: eq(
							{
								kind: "call",
								fn: "upper-case",
								args: [term(formField(country.uuid))],
							},
							literal("IT"),
						);
			const doc = editDoc(built.doc, (doc) => {
				if (source === "free text") {
					doc.fields[country.uuid] = {
						kind: "text",
						uuid: country.uuid,
						id: country.id,
						label: country.label,
					};
				} else
					inlineOf(doc.fields[country.uuid]).options = options(["it", "B"]);
				const shownRegion = doc.fields[region.uuid];
				if (shownRegion.kind !== "single_select")
					throw new Error("Missing the region.");
				shownRegion.relevant = shown();
				const shownSite = choiceNamed(doc, "site");
				shownSite.relevant = shown();
				lookupOf(shownSite).filter = lt(
					{
						kind: "call",
						fn: "position",
						args: [term(formField(region.uuid))],
					},
					literal(3),
				);
			});
			const distinct = rows.map((row, i) => ({
				...row,
				values: { ...row.values, [table.columns[0].id]: String(i) },
			}));
			expect(await verdicts(doc, table, distinct)).toMatchObject(clean);
			// Showing the site remains possible. A conflict still needs review.
			expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
		},
	);

	it.each(["display", "filter"] as const)(
		"leaves numeric coercion of dates to the worker's time zone (%s)",
		async (slot) => {
			const built = sharedSwitch(["r1", "r1"]);
			const { table, rows } = built;
			let doc = editChoice(built.doc, "site", (site) => {
				delete lookupOf(site).filter;
			});
			for (const input of ["2026-01-01", "20453"]) {
				const day = eq(
					{ kind: "call", fn: "number", args: [term(literal(input))] },
					literal(20453),
				);
				doc = editChoice(doc, "site", (site) => {
					if (slot === "display") site.relevant = day;
					else site.optionsSource = siteQuery(table, day);
				});
				expect(await verdicts(doc, table, rows), input).toMatchObject(
					input === "20453" ? duplicateValue : unverified,
				);
			}
		},
	);

	it("leaves a display condition over arbitrary text unverified", async () => {
		const { doc, table, rows } = cascade("unknown", "district");
		expect(await verdicts(doc, table, rows)).toMatchObject(unverified);
	});

	it.each(["r1", "r2"] as const)(
		"keeps a calculated answer in the same entry as the other branch (%s)",
		async (region) => {
			const { doc, table, rows } = sharedSwitch(["r1", region], true);
			expect(await verdicts(doc, table, rows)).toMatchObject(
				region === "r1" ? duplicateValue : clean,
			);
		},
	);

	it.each(["r1", "r2"] as const)(
		"checks the rows offered by one region under each country, including exports (second region %s)",
		async (region) => {
			const { doc, table, rows } = sharedSwitch(["r1", region]);
			const expected = region === "r1" ? duplicateValue : clean;
			expect(await verdicts(doc, table, rows)).toMatchObject(expected);
			const fixtureData = {
				...context(table),
				rowsByTable: new Map([[table.id, rows]]),
			};
			for (const mode of ["ccz", "hq-json", "hq-upload"] as const) {
				const carrier = exportCarrierFindings({ doc, mode, fixtureData });
				expect(
					carrier.rowFindings.map((finding) => finding.code),
					mode,
				).toEqual(expected.ordinary.map(([code]) => code));
			}
		},
	);
});

/* A prefix can leave a text unbound. The two rows below each need only
 * one answer to be nonblank. A pair of blank cells is compatible with
 * either row, while two incompatible branches never show together. */
describe("text answers in separate branches of the same switch", () => {
	function branches(
		count: number,
		second: "left" | "right" | "either",
		common?: "north" | "south",
	) {
		const table = wireTable("routes", [
			{ name: "code", type: "text" },
			{ name: "label", type: "text" },
			{ name: "west", type: "text" },
			{ name: "east", type: "text" },
			{ name: "prefix", type: "text" },
		]);
		const [code, label, west, east, prefix] = table.columns;
		const clauses: Expression[] = [];
		const fields = Array.from({ length: count }, (_, i) => {
			const direction = testUuid(`direction-${i}`);
			const directions = [west, east].map((column) => {
				const id = column.wireName + i;
				const uuid = testUuid(id);
				clauses.push(
					match(
						term(formField(uuid)),
						tableColumn(table.id, column.id),
						"starts-with",
					),
				);
				return f({
					kind: "text",
					id,
					uuid,
					relevant: eq(formField(direction), literal(column.wireName)),
				});
			});
			return [
				f({
					kind: "single_select",
					id: `direction${i}`,
					uuid: direction,
					optionsSource: {
						kind: "inline",
						options: ["west", "east"].map((value) => ({
							uuid: testUuid(`direction-${i}-${value}`),
							label: proseText(value),
							value,
						})),
					},
				}),
				...directions,
			];
		}).flat();
		if (common) {
			const uuid = testUuid("route-prefix");
			fields.push(f({ kind: "text", id: "route_prefix", uuid }));
			clauses.push(
				match(
					term(formField(uuid)),
					tableColumn(table.id, prefix.id),
					"starts-with",
				),
			);
		}
		const doc = buildDoc({
			modules: [
				{
					name: "Routes",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [
								...fields,
								f({
									kind: "single_select",
									id: "route",
									optionsSource: {
										kind: "lookup",
										tableId: table.id,
										valueColumnId: code.id,
										labelColumnId: label.id,
										filter: and(clauses[0], clauses[1], ...clauses.slice(2)),
									},
								}),
							],
						},
					],
				},
			],
		});
		const rows = [
			wireRow(table, "west", {
				code: "A",
				label: "First",
				west: common ? "" : "n",
				prefix: "north",
				east: "",
			}),
			wireRow(table, "other", {
				code: "A",
				label: "Second",
				west: second === "left" ? "north" : "",
				east: second === "right" ? "south" : "",
				prefix: common ?? "north",
			}),
		];
		return { doc, table, rows };
	}

	it.each(["left", "right", "either"] as const)(
		"checks whether both prefixes can hold in one entry (second row %s)",
		async (second) => {
			const { doc, table, rows } = branches(1, second);
			expect(await verdicts(doc, table, rows)).toMatchObject(
				second === "right" ? clean : duplicateValue,
			);
		},
	);

	it.each(["north", "south"] as const)(
		"checks the registered branch when reopening multiple prefix representatives across 729 branches (%s)",
		async (common) => {
			const { doc, table, rows } = branches(6, "either", common);
			rows.push(
				wireRow(table, "third", {
					code: "A",
					label: "Third",
					west: "",
					east: "",
					prefix: "east",
				}),
			);
			expect(await verdicts(doc, table, rows)).toMatchObject(
				common === "north" ? duplicateValue : clean,
			);
		},
	);

	it("discards a partial pass if the possible text branches exceed the limit", async () => {
		// The second row is possible under either answer or blank for each switch.
		const { doc, table, rows } = branches(11, "either");
		expect(3 ** 11).toBeGreaterThan(CHOICE_ANSWER_CHECK_LIMIT);
		expect(await verdicts(doc, table, rows)).toMatchObject(overLimit);
	});

	it("keeps incompatible prefixes separate when display branches overflow mid-scan", async () => {
		const { doc, table, rows } = branches(11, "either", "south");
		expect(await verdicts(doc, table, rows)).toMatchObject(clean);
	});
});

/* A display condition the choice question and an answer the filter reads have
 * in common (a group both sit in) hides them together: while the choice
 * question shows, the answer shows too, and any value can be given. One the
 * answers have in common, with the choice question outside, hides them all
 * at once, and Core then reads each as blank (`XPathPathExpr.getRefValue`),
 * a combination a worker also reaches by leaving them empty. Neither hides
 * one answer while another shows. Separate groups on one switch can
 * hide just one answer. */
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
	const distinct = [
		{ code: "X", kind: "village", parent: "P" },
		{ code: "Y", kind: "village", parent: "P" },
		{ code: "X", kind: "village", parent: "Q" },
	];
	/** Two villages of one parent share a code. */
	const duplicate = [
		{ code: "X", kind: "village", parent: "P" },
		{ code: "X", kind: "village", parent: "P" },
	];

	it.each([
		"one group",
		"answers in a group",
		"nested groups",
		"a switch another group shows",
		"a group and the question's own condition",
	] as const)("finds a clean table clean (%s)", async (shape) => {
		const { doc, table, rows } = grouped(shape, distinct);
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
		expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
	});

	// The group hides both answers at once: each reads blank, and the
	// choice question, outside it, offers the rows with no kind and no parent.
	it("names the duplicate a hidden group's blank answers offer", async () => {
		const { doc, table, rows } = grouped("answers in a group", [
			{ code: "X", kind: "", parent: "" },
			{ code: "X", kind: "", parent: "" },
		]);
		expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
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
	it("excludes a nonblank pair that never shows together", async () => {
		const { doc, table, rows } = grouped("two groups on one switch", duplicate);
		expect(await verdicts(doc, table, rows)).toMatchObject(clean);
	});

	it.each([
		{ kind: "", parent: "P" },
		{ kind: "village", parent: "" },
		{ kind: "", parent: "" },
	])(
		"names a duplicate reachable with hidden blanks ($kind, $parent)",
		async (pair) => {
			const { doc, table, rows } = grouped(
				"two groups on one switch",
				duplicate.map((row) => ({ ...row, ...pair })),
			);
			expect(await verdicts(doc, table, rows)).toMatchObject(duplicateValue);
		},
	);
});
