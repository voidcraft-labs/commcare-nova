import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { DESTINATIONS_LOOKUP } from "@/lib/__tests__/lookupFixtures";
import { lookupAppFixture } from "@/lib/commcare/__tests__/lookupAppFixtures";
import { lookupSelectSourceRowFindings } from "@/lib/commcare/lookup/selectSourceRows";
import { proseText } from "@/lib/domain";
import {
	and,
	eq,
	formField,
	ifExpr,
	literal,
	tableColumn,
	tableLookup,
	term,
} from "@/lib/domain/expression";
import type { Expression } from "@/lib/domain/expression/types";
import { lookupRowIdSchema } from "@/lib/domain/lookupIds";
import { assignedChoiceSources } from "../assignedChoices";
import { stageChoiceFixture } from "../stagedChoiceFixture";
import {
	verifyWorkerChoices,
	type WorkerChoiceRow,
} from "../workerChoiceProof";

it("checks a worker’s own base rows and catches exact duplicate answers across pages and differently chunked bytes", async () => {
	const { doc, table, rows } = lookupAppFixture(false, true);
	function entry(
		index: number,
		value: string,
		chunkSize: number,
	): WorkerChoiceRow {
		return {
			row: rows[index],
			read: (atom) =>
				atom.slot.kind === "attribute"
					? (async function* () {
							const bytes = Buffer.from(value);
							for (let i = 0; i < bytes.length; i += chunkSize)
								yield bytes.subarray(i, i + chunkSize);
						})()
					: undefined,
		};
	}
	const all = [
		entry(0, "001é😀", 2),
		entry(1, "other", 4),
		entry(2, "001é😀", 1),
	];
	async function check(source: WorkerChoiceRow[]) {
		return verifyWorkerChoices(
			doc,
			table,
			async function* () {
				yield* source;
			},
			{
				workerBinding: "one named worker at this source",
				reopenRow: async (position) => source[position - 1],
			},
		);
	}
	const both = await check(all);
	expect(both.issues.filter((is) => is.kind === "duplicate")).not.toHaveLength(
		0,
	);
	expect(
		both.issues.every(
			(issue) =>
				issue.kind === "duplicate" &&
				issue.count === 2 &&
				issue.firstPositions.join() === "1,3",
		),
		JSON.stringify(both.issues),
	).toBe(true);
	expect((await check([all[0], all[1]])).issues).toEqual([]);
	expect((await check([all[2]])).issues).toEqual([]);
	expect(
		(await check([])).issues.every((issue) => issue.kind === "empty-source"),
	).toBe(true);
	expect(
		(await check([entry(0, " padded ", 1)])).issues.some(
			(i) => i.kind === "whitespace",
		),
	).toBe(true);
	const dirty = await check([entry(0, "a\tb", 1)]);
	expect(dirty.issues.some((issue) => issue.kind === "whitespace")).toBe(true);
});

it("checks codes within every reachable province in ordinary and streamed fixtures", async () => {
	const { doc, table, rows, context } = lookupAppFixture();
	const field = Object.values(doc.fields).find((f) => f.id === "filtered");
	if (!field) throw new Error("Expected a district-filtered choice");
	const fieldUuid = field.uuid;
	const [value, , province] = table.columns;
	async function observe(sharedProvince: boolean) {
		const at = rows.slice(0, 2).map((r, index) => ({
			...r,
			values: {
				...r.values,
				[value.id]: index === 0 ? "\t shared  " : "shared",
				[province.id]: index === 0 ? " p1 " : sharedProvince ? "p1" : "p2",
			},
		}));
		const ordinary = lookupSelectSourceRowFindings(doc, {
			...context,
			rowsByTable: new Map([[table.id, at]]),
		});
		const source: WorkerChoiceRow[] = at.map((row) => ({
			row,
			read: (atom) =>
				atom.slot.kind === "cell" &&
				(atom.slot.columnId === province.id || atom.slot.columnId === value.id)
					? (async function* () {
							const bytes = Buffer.from(atom.text);
							for (const byte of bytes) yield Buffer.from([byte]);
						})()
					: undefined,
		}));
		const streamed = await verifyWorkerChoices(
			doc,
			table,
			async function* () {
				yield* source;
			},
			{
				workerBinding: "worker with both districts",
				reopenRow: async (pos) => source[pos - 1],
			},
		);
		return {
			ordinary: ordinary
				.filter((e) => e.location.fieldUuid === fieldUuid)
				.map((e) => e.code),
			streamed: streamed.issues
				.filter((e) => e.owner === fieldUuid)
				.map((e) => [e.kind, e.count, ...e.firstPositions]),
		};
	}
	expect(await observe(false)).toEqual({ ordinary: [], streamed: [] });
	expect(await observe(true)).toEqual({
		ordinary: ["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE"],
		streamed: [["duplicate", 2, 1, 2]],
	});
});

it("uses each predicate's current candidate positions in ordinary and streamed lookup tables", async () => {
	const { doc, table, context, rows } = lookupAppFixture();
	const field = Object.values(doc.fields).find((f) => f.id === "filtered");
	if (field?.kind !== "single_select")
		throw new Error("The visit needs a filtered question.");
	const [code, label, district] = table.columns;
	const rowColumn = (column: typeof code) =>
		({
			kind: "term",
			term: { kind: "table-column", tableId: table.id, columnId: column.id },
		}) as const;
	const literal = (value: string | number) =>
		({ kind: "term", term: { kind: "literal", value } }) as const;
	const onlyDistrict = {
		kind: "eq",
		left: rowColumn(district),
		right: literal("p1"),
	} as const;
	const second = {
		kind: "arith",
		op: "div",
		left: literal(4),
		right: literal(2),
	} as const;
	const source = rows.map((row, i) => ({
		row: {
			...row,
			values: {
				...row.values,
				[code.id]: i === 2 ? "bad code" : row.values[code.id],
			},
		},
	}));
	for (const [predicates, expected] of [
		[[onlyDistrict, second], 1],
		[[second, onlyDistrict], 0],
	] as const) {
		const edited = editDoc(doc, (draft) => {
			const changed = draft.fields[field.uuid];
			if (changed.kind !== "single_select")
				throw new Error("The district choice changed kind.");
			changed.optionsSource = {
				kind: "query",
				rows: { kind: "table-rows", tableId: table.id, where: [...predicates] },
				rowValue: rowColumn(code),
				rowLabel: rowColumn(label),
			};
		});
		const findings = lookupSelectSourceRowFindings(edited, {
			...context,
			rowsByTable: new Map([[table.id, source.map((r) => r.row)]]),
		});
		expect(
			findings.filter(
				(e) =>
					e.location.fieldUuid === field.uuid &&
					e.code === "LOOKUP_SELECT_SOURCE_VALUE_WHITESPACE",
			),
		).toHaveLength(expected);
		const verified = await verifyWorkerChoices(
			edited,
			table,
			async function* () {
				yield* source;
			},
			{ workerBinding: "whole fixture", reopenRow: async (p) => source[p - 1] },
		);
		expect(
			verified.issues.filter(
				(e) => e.owner === field.uuid && e.kind === "whitespace",
			),
		).toHaveLength(expected);
	}
});

it.each([
	{ prefixes: ["d1", "d2", "d3"], positions: "" },
	{ prefixes: ["d1", "d", "d2"], positions: "1,2,3" },
	{ prefixes: ["d1", "", "d2"], positions: "1,2,3" },
	{ prefixes: ["d1", "d2", "d10"], positions: "1,3" },
	{
		mode: "contains",
		prefixes: ["left", "right", "center"],
		positions: "1,2,3",
	},
	{ mode: "ends-with", prefixes: [" d1 ", "1", "d2"], positions: "1,2" },
	{ mode: "ends-with", prefixes: ["east", "west", "north"], positions: "" },
])(
	"checks answer prefixes $prefixes for overlapping worker choices",
	async ({ prefixes, positions, mode }) => {
		const { table, rows, context } = lookupAppFixture();
		const [code, label, district] = table.columns;
		const question = testUuid("district-prefix-question");
		const answer = { kind: "term", term: formField(question) } as const;
		const column = {
			kind: "term",
			term: tableColumn(table.id, district.id),
		} as const;
		const prefix: Expression =
			mode === "contains" || mode === "ends-with"
				? { kind: "call", fn: mode, args: [answer, column] }
				: {
						kind: "match",
						mode: "starts-with",
						property: answer,
						value: column,
					};
		const doc = buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Village",
							type: "survey",
							fields: [
								f({ kind: "text", id: "note", uuid: question }),
								f({
									kind: "single_select",
									id: "village",
									optionsSource: {
										kind: "lookup",
										tableId: table.id,
										valueColumnId: code.id,
										labelColumnId: label.id,
										filter: prefix,
									},
								}),
							],
						},
					],
				},
			],
		});
		const source = prefixes.map((prefix, i) => ({
			row: {
				...rows[i],
				values: {
					[code.id]: "common",
					[label.id]: `Village ${i + 1}`,
					[district.id]: prefix,
				},
			},
		}));
		const ordinary = lookupSelectSourceRowFindings(doc, {
			...context,
			rowsByTable: new Map([[table.id, source.map((r) => r.row)]]),
		});
		expect(
			ordinary.map((x) => [x.code, x.details?.offendingRowPositions]),
		).toEqual(
			positions ? [["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", positions]] : [],
		);
		const worker = await verifyWorkerChoices(
			doc,
			table,
			async function* () {
				yield* source;
			},
			{
				workerBinding: "district survey",
				reopenRow: async (p) => source[p - 1],
			},
		);
		expect(
			worker.issues.map((x) => [x.kind, x.firstPositions.join(",")]),
		).toEqual(positions ? [["duplicate", positions]] : []);
	},
);

it.each([
	{ districts: ["a", "bb", "cc"], duplicate: false },
	{ districts: ["a", "a", "bb"], duplicate: false },
	{ districts: ["a", "bb", "bb"], duplicate: true },
])(
	"checks the reachable district after a length guard ($districts)",
	async ({ districts, duplicate }) => {
		const { table, rows, context } = lookupAppFixture();
		const [code, label, district] = table.columns;
		const question = testUuid("earlier-district-answer");
		const answer = term(formField(question));
		const column = (id: typeof code.id) => term(tableColumn(table.id, id));
		const doc = buildDoc({
			modules: [
				{
					name: "Districts",
					forms: [
						{
							name: "Village",
							type: "survey",
							fields: [
								f({ kind: "text", id: "district", uuid: question }),
								f({
									kind: "single_select",
									id: "village",
									optionsSource: {
										kind: "query",
										rows: {
											kind: "table-rows",
											tableId: table.id,
											where: [
												eq(column(district.id), answer),
												{
													kind: "gte",
													left: {
														kind: "call",
														fn: "string-length",
														args: [answer],
													},
													right: term({ kind: "literal", value: 2 }),
												},
											],
										},
										rowLabel: column(label.id),
										rowValue: column(code.id),
									},
								}),
							],
						},
					],
				},
			],
		});
		const source = rows.map((row, i) => ({
			row: {
				...row,
				values: {
					...row.values,
					[code.id]: "common",
					[district.id]: districts[i],
				},
			},
		}));
		const ordinary = lookupSelectSourceRowFindings(doc, {
			...context,
			rowsByTable: new Map([[table.id, source.map((r) => r.row)]]),
		});
		expect(ordinary.map((x) => x.code)).toEqual(
			duplicate ? ["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE"] : [],
		);
		const verified = await verifyWorkerChoices(
			doc,
			table,
			async function* () {
				yield* source;
			},
			{ workerBinding: "districts", reopenRow: async (p) => source[p - 1] },
		);
		expect(verified.issues.map((x) => [x.kind, x.firstPositions])).toEqual(
			duplicate ? [["duplicate", [2, 3]]] : [],
		);
	},
);

it("groups by province and district together, and ignores districts an earlier select cannot offer", async () => {
	const { table, rows, context } = lookupAppFixture();
	const [code, district, province] = table.columns;
	const provinceQuestion = testUuid("province-choice");
	const districtQuestion = testUuid("district-answer");
	const doc = buildDoc({
		modules: [
			{
				name: "Visits",
				forms: [
					{
						name: "Village",
						type: "survey",
						fields: [
							f({
								kind: "single_select",
								id: "province",
								uuid: provinceQuestion,
								optionsSource: {
									kind: "inline",
									options: [
										{
											uuid: testUuid("north-choice"),
											label: proseText("North"),
											value: "north",
										},
									],
								},
							}),
							f({ kind: "text", id: "district", uuid: districtQuestion }),
							f({
								kind: "single_select",
								id: "village",
								optionsSource: {
									kind: "lookup",
									tableId: table.id,
									valueColumnId: code.id,
									labelColumnId: district.id,
									filter: and(
										eq(
											tableColumn(table.id, province.id),
											formField(provinceQuestion),
										),
										eq(
											tableColumn(table.id, district.id),
											formField(districtQuestion),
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
	const source = Array.from({ length: 503 }, (_, i) => ({
		row: {
			...rows[0],
			values: {
				[code.id]: "common",
				[province.id]: i < 500 || i === 502 ? "north" : "retired",
				[district.id]: i < 500 ? String(i) : "299",
			},
		},
	}));
	const ordinary = lookupSelectSourceRowFindings(doc, {
		...context,
		rowsByTable: new Map([[table.id, source.map((r) => r.row)]]),
	});
	expect(
		ordinary.map((finding) => [
			finding.code,
			finding.details?.offendingRowPositions,
		]),
	).toEqual([["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", "300,503"]]);
	const reopens: number[] = [];
	const streamed = await verifyWorkerChoices(
		doc,
		table,
		async function* () {
			yield* source;
		},
		{
			workerBinding: "all workers",
			reopenRow: async (pos) => {
				reopens.push(pos);
				return source[pos - 1];
			},
		},
	);
	expect(
		streamed.issues.map((issue) => [
			issue.kind,
			issue.count,
			issue.firstPositions,
		]),
	).toEqual([["duplicate", 2, [300, 503]]]);
	expect(reopens).toEqual([300]);
});

it.each([
	{ indexed: false, dynamic: false },
	{ indexed: true, dynamic: false },
	{ indexed: false, dynamic: true },
	{ indexed: true, dynamic: true },
	{ indexed: false, dynamic: true, required: true },
	{ indexed: true, dynamic: true, required: true },
])(
	"checks a prefix over a sparse repeated column without opening unrelated large attributes (indexed $indexed, dynamic $dynamic)",
	async ({ indexed, dynamic, required }) => {
		const { table, rows, context } = lookupAppFixture(false, true);
		const [code, alias, district] = table.columns;
		if (!indexed) delete alias.index;
		const prefix = testUuid("restored-prefix");
		const doc = buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Choice",
							type: "survey",
							fields: [
								f({
									kind: "text",
									id: "prefix",
									uuid: prefix,
									...(required && {
										required: true,
										default_value: term({ kind: "literal", value: "nor" }),
									}),
								}),
								f({
									kind: "single_select",
									id: "visit",
									optionsSource: {
										kind: "query",
										rows: {
											kind: "table-rows",
											tableId: table.id,
											where: [
												{
													kind: "match",
													mode: "starts-with",
													property: {
														kind: "term",
														term: tableColumn(table.id, alias.id),
													},
													value: {
														kind: "term",
														term: dynamic
															? formField(prefix)
															: { kind: "literal", value: "north" },
													},
												},
											],
										},
										rowValue: {
											kind: "term",
											term: tableColumn(table.id, code.id),
										},
										rowLabel: {
											kind: "term",
											term: tableColumn(table.id, district.id),
										},
									},
								}),
							],
						},
					],
				},
			],
		});
		const source = rows.map((row, i) => ({
			row: {
				...row,
				values: {
					...row.values,
					[code.id]: dynamic
						? String(i + 1)
						: i === 0
							? "excluded code"
							: "shared",
				},
				occurrences: {
					[alias.id]:
						i === 0
							? []
							: [
									{
										properties:
											row.occurrences?.[alias.id]?.[0]?.properties ?? {},
										text: "north",
									},
								],
				},
			},
			read: (atom: Parameters<NonNullable<WorkerChoiceRow["read"]>>[0]) => {
				if (atom.slot.kind === "property")
					throw new Error("Opened an unrelated large occurrence attribute");
				return undefined;
			},
		}));
		const ordinary = lookupSelectSourceRowFindings(doc, {
			...context,
			rowsByTable: new Map([[table.id, source.map((r) => r.row)]]),
		});
		expect(
			ordinary.map((finding) => [
				finding.code,
				finding.details?.offendingRowPositions,
			]),
		).toEqual(
			indexed
				? [["LOOKUP_CHOICE_FILTER_INVALID_PATH", "1,2,3"]]
				: dynamic
					? []
					: [["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", "2,3"]],
		);
		const streamed = await verifyWorkerChoices(
			doc,
			table,
			async function* () {
				yield* source;
			},
			{
				workerBinding: "restored worker",
				reopenRow: async (p) => source[p - 1],
			},
		);
		expect(
			streamed.issues.map((issue) => [
				issue.kind,
				issue.count,
				issue.firstPositions,
			]),
		).toEqual(
			indexed
				? [["invalid-filter-path", 3, [1, 2, 3]]]
				: dynamic
					? []
					: [["duplicate", 2, [2, 3]]],
		);
	},
);

it.each([false, true])(
	"checks the reachable ordinals, including answers from another Android question (external %s)",
	async (external) => {
		const { table, context, rows } = lookupAppFixture();
		const [code, name] = table.columns;
		const index = testUuid("ordinal-answer");
		const col = (column: typeof code) =>
			({ kind: "term", term: tableColumn(table.id, column.id) }) as const;
		const doc = buildDoc({
			modules: [
				{
					name: "Districts",
					forms: [
						{
							type: "survey",
							name: "Village",
							fields: [
								...(external
									? [
											f({
												kind: "text",
												id: "scan",
												androidApp: {
													kind: "open-app",
													action: "org.example.Scan",
													send: [],
													receive: [{ name: "selected", question: index }],
												},
											}),
										]
									: []),
								f({
									kind: "single_select",
									id: "row_number",
									uuid: index,
									optionsSource: {
										kind: "inline",
										options: ["2.5", "3", "outside"].map((value) => ({
											value,
											uuid: testUuid(`index-${value}`),
											label: proseText(value),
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
											where: [
												{
													kind: "call",
													fn: "number",
													args: [{ kind: "term", term: formField(index) }],
												},
											],
										},
										rowValue: col(code),
										rowLabel: col(name),
									},
								}),
							],
						},
					],
				},
			],
		});
		for (const [last, expected] of [
			["shared", []],
			["bad code", [3]],
		] as const) {
			const entries = rows.map((row, i) => ({
				row: {
					...row,
					values: { ...row.values, [code.id]: ["", "shared", last][i] },
				},
			}));
			const findings = lookupSelectSourceRowFindings(doc, {
				...context,
				rowsByTable: new Map([[table.id, entries.map((e) => e.row)]]),
			});
			expect(
				findings.flatMap(
					(e) => e.details?.offendingRowPositions?.split(",").map(Number) ?? [],
				),
			).toEqual(external ? [1, ...expected] : expected);
			const streamed = await verifyWorkerChoices(
				doc,
				table,
				async function* () {
					yield* entries;
				},
				{
					workerBinding: "test-worker",
					reopenRow: async (p) => entries[p - 1],
				},
			);
			expect(streamed.issues.flatMap((e) => e.firstPositions)).toEqual(
				external ? [1, ...expected] : expected,
			);
		}
	},
);

it.each(["first", "empty"] as const)(
	"checks the selected fixture occurrence when the saved-code projection is %s",
	async (selection) => {
		const { table, context, rows } = lookupAppFixture();
		const [code, label] = table.columns;
		const col = (column: typeof code) =>
			({ kind: "term", term: tableColumn(table.id, column.id) }) as const;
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
									id: "village",
									optionsSource: {
										kind: "query",
										rows: { kind: "table-rows", tableId: table.id, where: [] },
										rowValue: {
											kind: "filtered-nodes",
											of: col(code),
											where: [
												selection === "first"
													? {
															kind: "term",
															term: { kind: "literal", value: 1 },
														}
													: { kind: "match-none" },
											],
										},
										rowLabel: col(label),
									},
								}),
							],
						},
					],
				},
			],
		});
		const duplicates = rows.map((row) => ({
			row: { ...row, values: { ...row.values, [code.id]: "shared" } },
		}));
		const ordinary = lookupSelectSourceRowFindings(doc, {
			...context,
			rowsByTable: new Map([[table.id, duplicates.map((e) => e.row)]]),
		});
		expect(
			ordinary.map((e) => [e.code, e.details?.offendingRowPositions]),
		).toEqual([
			[
				selection === "first"
					? "LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE"
					: "LOOKUP_SELECT_SOURCE_VALUE_BLANK",
				"1,2,3",
			],
		]);
		const streamed = await verifyWorkerChoices(
			doc,
			table,
			async function* () {
				yield* duplicates;
			},
			{
				workerBinding: "one worker",
				reopenRow: async (position) => duplicates[position - 1],
			},
		);
		expect(streamed.issues.map((i) => [i.kind, i.firstPositions])).toEqual([
			[selection === "first" ? "duplicate" : "blank", [1, 2, 3]],
		]);
	},
);

it.each(
	["plain", "value", "label", "unknown"].flatMap((index) =>
		[false, true].map((dynamic) => ({ index, dynamic })),
	),
)(
	"checks the same offered repeated values in ordinary and paged publication with $index index and dynamic=$dynamic",
	async ({ index, dynamic }) => {
		const { table, rows, context } = lookupAppFixture(false, true);
		const [code, alias, label] = table.columns;
		for (const column of table.columns) {
			delete column.index;
			if (index === "unknown") column.index = "unobserved";
			else if (index === column.wireName) column.index = "indexed";
		}
		const read = (id: typeof alias.id): Expression => ({
			kind: "term",
			term: tableColumn(table.id, id),
		});
		const selector = testUuid("repeated-field-answer");
		const predicate = eq(
			tableColumn(table.id, alias.id),
			dynamic
				? formField(selector)
				: {
						kind: "literal",
						value: "south",
					},
		);
		const survey = buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Places",
							type: "survey",
							fields: [
								f({ kind: "text", id: "filter", uuid: selector }),
								f({
									kind: "single_select",
									id: "village",
									optionsSource: {
										kind: "query",
										rows: {
											kind: "table-rows",
											tableId: table.id,
											where: [predicate],
										},
										rowLabel: read(label.id),
										rowValue: read(code.id),
									},
								}),
							],
						},
					],
				},
			],
		});
		const source = rows.map((row, i) => ({
			row: {
				...row,
				values: { ...row.values, [code.id]: i === 2 ? "bad code" : "ok" },
				occurrences: {
					[alias.id]: [["west"], [], ["south", "east"]][i].map((text) => ({
						text,
						properties: {},
					})),
				},
			},
		}));
		const ordinary = lookupSelectSourceRowFindings(survey, {
			...context,
			rowsByTable: new Map([[table.id, source.map((s) => s.row)]]),
		});
		const streamed = await verifyWorkerChoices(
			survey,
			table,
			async function* () {
				yield* source;
			},
			{
				workerBinding: "authenticated restore",
				reopenRow: async (p) => source[p - 1],
			},
		);
		const expected =
			index === "label"
				? ["LOOKUP_SELECT_SOURCE_VALUE_WHITESPACE", "whitespace"]
				: index === "unknown"
					? ["LOOKUP_CHOICE_INDEX_UNOBSERVED", "index-unobserved"]
					: ["LOOKUP_CHOICE_FILTER_INVALID_PATH", "invalid-filter-path"];
		expect(ordinary.map((e) => e.code)).toEqual([expected[0]]);
		expect(streamed.issues.map((e) => e.kind)).toEqual([expected[1]]);
	},
);

it.each(
	[false, true].flatMap((required) =>
		[false, true].map((overlap) => ({ required, overlap })),
	),
)(
	"evaluates a transformed earlier select before checking shared codes (required=$required, overlap=$overlap)",
	async ({ required, overlap }) => {
		const { table, rows, context } = lookupAppFixture();
		const [code, label, district] = table.columns;
		const region = testUuid("finite-district-answer");
		const survey = buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Location",
							type: "survey",
							fields: [
								f({
									kind: "single_select",
									id: "district",
									uuid: region,
									required,
									optionsSource: {
										kind: "inline",
										options: ["P1", "P2"].map((value) => ({
											uuid: testUuid(`district-${value}`),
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
											where: [
												{
													kind: "eq",
													left: {
														kind: "term",
														term: tableColumn(table.id, district.id),
													},
													right: {
														kind: "call",
														fn: "lower-case",
														args: [{ kind: "term", term: formField(region) }],
													},
												},
											],
										},
										rowValue: {
											kind: "term",
											term: tableColumn(table.id, code.id),
										},
										rowLabel: {
											kind: "term",
											term: tableColumn(table.id, label.id),
										},
									},
								}),
							],
						},
					],
				},
			],
		});
		const source = rows.map((row, i) => ({
			row: {
				...row,
				values: {
					...row.values,
					[code.id]: i === 2 ? "unused code" : "shared",
					[district.id]:
						i === 2 ? "retired" : i === 1 && !overlap ? "p2" : "p1",
				},
			},
		}));
		const ordinary = lookupSelectSourceRowFindings(survey, {
			...context,
			rowsByTable: new Map([[table.id, source.map((r) => r.row)]]),
		});
		expect(
			ordinary.map((error) => [
				error.code,
				error.details?.offendingRowPositions,
			]),
		).toEqual(overlap ? [["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", "1,2"]] : []);
		const paged = await verifyWorkerChoices(
			survey,
			table,
			async function* () {
				yield* source;
			},
			{
				workerBinding: "whole delivered fixture",
				reopenRow: async (p) => source[p - 1],
			},
		);
		expect(
			paged.issues.map((issue) => [issue.kind, issue.firstPositions]),
		).toEqual(overlap ? [["duplicate", [1, 2]]] : []);
	},
);

it.each(["web-apps", "android", null] as const)(
	"checks only rows reached on the declared platform %s in a 1,001-row indexed table",
	async (runsOnlyOn) => {
		const { table, context, rows } = lookupAppFixture();
		const [code, name, rank] = table.columns;
		rank.index = "indexed";
		const read = (column: typeof code): Expression => ({
			kind: "term",
			term: tableColumn(table.id, column.id),
		});
		const doc = buildDoc(
			{
				modules: [
					{
						name: "Villages",
						forms: [
							{
								name: "Choose",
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
											rowValue: read(code),
											rowLabel: read(name),
										},
									}),
								],
							},
						],
					},
				],
			},
			(doc) => {
				doc.appSettings.runsOnlyOn = runsOnlyOn ?? undefined;
			},
		);
		const source = Array.from({ length: 1001 }, (_, i) => ({
			...rows[0],
			id: lookupRowIdSchema.parse(
				`018f0000-0000-7000-8000-${i.toString(16).padStart(12, "0")}`,
			),
			values: {
				[code.id]: i === 1 ? "" : i === 2 ? "bad code" : "ok",
				[name.id]: "Village",
				[rank.id]: ["west", "", "south"][i] ?? "z".repeat(2200),
			},
		}));
		const findings = lookupSelectSourceRowFindings(doc, {
			...context,
			definitions: [table],
			rowsByTable: new Map([[table.id, source]]),
		});
		function delivered(row: (typeof source)[number]): WorkerChoiceRow {
			return {
				row,
				read: (atom) =>
					row === source[2] &&
					atom.slot.kind === "cell" &&
					atom.slot.columnId === rank.id
						? (async function* () {
								yield Buffer.alloc(65536, 32);
								yield Buffer.from("so");
								yield Buffer.from("uth");
								yield Buffer.alloc(65536, 32);
							})()
						: undefined,
			};
		}
		const reopened = new Set<number>();
		const proof = await verifyWorkerChoices(
			doc,
			table,
			async function* () {
				for (const row of source) yield delivered(row);
			},
			{
				workerBinding: "one full fixture",
				rowCount: source.length,
				reopenRow: async (p) => {
					reopened.add(p);
					return delivered(source[p - 1]);
				},
			},
		);
		const expected =
			runsOnlyOn === "web-apps" ? [3] : runsOnlyOn === "android" ? [2] : [2, 3];
		expect(
			findings.flatMap((e) => Number(e.details?.offendingRowPositions)).sort(),
		).toEqual(expected);
		expect(proof.issues.flatMap((e) => e.firstPositions).sort()).toEqual(
			expected,
		);
		if (runsOnlyOn !== "android") expect(reopened.size).toBe(source.length);
	},
);

it("asks for the actual index when only one possible covering field puts a blank in the second position", async () => {
	const { table, rows, context } = lookupAppFixture();
	const [code, name, district] = table.columns;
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
						],
					},
				],
			},
		],
	});
	const source = rows.map((row, i) => ({
		row: {
			...row,
			values: {
				[code.id]: ["A", "B", ""][i],
				[name.id]: ["Alpha", "Beta", "Gamma"][i],
				[district.id]: ["a", "c", "b"][i],
			},
		},
	}));
	for (const schema of ["plain", "all", "district", "unknown"]) {
		for (const column of table.columns) {
			delete column.index;
			if (schema === "unknown") column.index = "unobserved";
			else if (
				schema === "all" ||
				(schema === "district" && column.id === district.id)
			)
				column.index = "indexed";
		}
		const findings = lookupSelectSourceRowFindings(doc, {
			...context,
			definitions: [table],
			rowsByTable: new Map([[table.id, source.map((s) => s.row)]]),
		});
		const checked = await verifyWorkerChoices(
			doc,
			table,
			async function* () {
				yield* source;
			},
			{
				workerBinding: "global fixture",
				reopenRow: async (pos) => source[pos - 1],
			},
		);
		expect(findings.map((e) => e.code)).toEqual(
			schema === "unknown"
				? ["LOOKUP_CHOICE_INDEX_UNOBSERVED"]
				: schema === "district"
					? ["LOOKUP_SELECT_SOURCE_VALUE_BLANK"]
					: [],
		);
		expect(checked.issues.map((i) => i.kind)).toEqual(
			schema === "unknown"
				? ["index-unobserved"]
				: schema === "district"
					? ["blank"]
					: [],
		);
	}
});

it("checks two disjoint pages of duplicate representatives through the final data row of a full workbook", {
	timeout: 240_000,
}, async () => {
	const { table, rows } = lookupAppFixture();
	const [code, label] = table.columns;
	const doc = buildDoc({
		modules: [
			{
				name: "Visits",
				forms: [
					{
						name: "Village",
						type: "survey",
						fields: [
							f({
								kind: "single_select",
								id: "village",
								optionsSource: {
									kind: "lookup",
									tableId: table.id,
									valueColumnId: code.id,
									labelColumnId: label.id,
								},
							}),
						],
					},
				],
			},
		],
	});
	const count = 499_997;
	function rowAt(position: number): WorkerChoiceRow {
		const first =
			position === count ? 300_000 : position === count - 1 ? 1 : position;
		return {
			row: {
				...rows[0],
				values: { ...rows[0].values, [code.id]: String(first) },
			},
		};
	}
	const checked = await verifyWorkerChoices(
		doc,
		table,
		async function* () {
			for (let i = 1; i <= count; i++) yield rowAt(i);
		},
		{
			rowCount: count,
			reopenRow: async (p) => rowAt(p),
			workerBinding: "complete worker fixture",
		},
	);
	expect(checked.rows).toBe(count);
	expect(checked.issues).toMatchObject([
		{
			kind: "duplicate",
			count: 4,
			firstPositions: [1, 300_000, count - 1, count],
		},
	]);
});

it.each(["distinct", "duplicate", "filtered"] as const)(
	"checks codes projected by the worker's earlier answer (%s)",
	async (mode) => {
		const { table, rows, context } = lookupAppFixture(false, true);
		for (const col of table.columns) delete col.index;
		const [code, alias, label] = table.columns;
		const language = testUuid("projection-language");
		const french = eq(formField(language), { kind: "literal", value: "fr" });
		const alt = ifExpr(
			french,
			term({ kind: "literal", value: 2 }),
			term({ kind: "literal", value: 1 }),
		);
		const where: Expression[] =
			mode === "filtered"
				? [
						{
							kind: "or",
							clauses: [
								{ kind: "not", clause: french },
								eq(tableColumn(table.id, code.id), {
									kind: "literal",
									value: "0",
								}),
							],
						},
					]
				: [];
		const doc = buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [
								f({ kind: "text", id: "language", uuid: language }),
								f({
									kind: "single_select",
									id: "village",
									optionsSource: {
										kind: "query",
										rows: { kind: "table-rows", tableId: table.id, where },
										rowLabel: term(tableColumn(table.id, label.id)),
										rowValue: {
											kind: "filtered-nodes",
											of: term(tableColumn(table.id, alias.id)),
											where: [alt],
										},
									},
								}),
							],
						},
					],
				},
			],
		});
		// A/B and B/A are distinct for each language. Reusing B in French
		// conflicts only when both rows can actually be on the screen.
		const source = rows.map((row, i) => ({
			row: {
				...row,
				values: { ...row.values, [code.id]: String(i) },
				occurrences: {
					...row.occurrences,
					[alias.id]: [
						["A", "B"],
						["B", mode === "distinct" ? "A" : "B"],
						["C", "D"],
					][i].map((text) => ({ text, properties: {} })),
				},
			},
		}));
		const ordinary = lookupSelectSourceRowFindings(doc, {
			...context,
			rowsByTable: new Map([[table.id, source.map((x) => x.row)]]),
		});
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
		expect(
			ordinary.map((e) => [e.code, e.details?.offendingRowPositions]),
		).toEqual(
			mode === "duplicate"
				? [["LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE", "1,2"]]
				: [],
		);
		expect(streamed.issues.map((e) => [e.kind, e.firstPositions])).toEqual(
			mode === "duplicate" ? [["duplicate", [1, 2]]] : [],
		);
	},
);

it.each([
	{ count: 1000, privateSource: false },
	{ count: 1001, privateSource: false },
	{ count: 1000, privateSource: true },
	{ count: 1001, privateSource: true },
])(
	"checks a $count-row dependency in the same worker's choice fixture, with private source $privateSource",
	async ({ count, privateSource }) => {
		const { table: input, rows } = lookupAppFixture(false, true);
		const table = {
			...input,
			workerAccess: privateSource ? ("assigned" as const) : undefined,
		};
		const dependency = {
			...DESTINATIONS_LOOKUP.definition,
			workerAccess: privateSource ? undefined : ("assigned" as const),
		};
		const [code, alias, label] = table.columns;
		const [key, answer] = dependency.columns;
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
									id: "clinic",
									optionsSource: {
										kind: "query",
										rows: { kind: "table-rows", tableId: table.id, where: [] },
										rowLabel: term(tableColumn(table.id, label.id)),
										rowValue: {
											kind: "filtered-nodes",
											of: term(tableColumn(table.id, alias.id)),
											where: [
												ifExpr(
													eq(
														tableLookup(
															dependency.id,
															answer.id,
															eq(
																tableColumn(dependency.id, key.id),
																literal("active"),
															),
														),
														literal("include-unique-codes"),
													),
													term(literal(1)),
													term(literal(2)),
												),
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
		expect(
			assignedChoiceSources(doc, [table, dependency], {
				server: "production",
				domain: "proof",
			}),
		).toEqual(new Set([table.id]));
		const entries = rows.map((row, i) => ({
			row: {
				...row,
				values: { ...row.values, [code.id]: String(i + 1) },
				occurrences: {
					...row.occurrences,
					[alias.id]: [
						{ text: String(i + 1), properties: {} },
						{ text: "same", properties: {} },
					],
				},
			},
		}));
		for (const enabled of [true, false]) {
			using scratch = new DisposableStack();
			const staged = stageChoiceFixture(dependency, scratch);
			for (let i = 1; i <= count; i++) {
				staged.stageRow({
					attributes: {},
					fields: [
						{
							name: key.wireName,
							text: i === count ? "active" : String(i),
							properties: {},
						},
						{
							name: answer.wireName,
							text:
								i === count && enabled ? "include-unique-codes" : "disabled",
							properties: {},
						},
					],
				});
			}
			const fixture = staged.finish(new Set([key.wireName]), "same worker");
			const instance = await fixture.projectionInstance();
			const checked = await verifyWorkerChoices(
				doc,
				table,
				async function* () {
					yield* entries;
				},
				{
					workerBinding: "same worker",
					rowCount: entries.length,
					reopenRow: async (position) => entries[position - 1],
					projectionFixtures: {
						definitions: [table, fixture.definition],
						rowsByTable: new Map(),
						projectRevision: dependency.definitionRevision,
						stagedInstances: new Map([[dependency.id, instance]]),
					},
				},
			);
			expect(checked.issues.map((issue) => issue.kind)).toEqual(
				enabled ? [] : ["duplicate"],
			);
		}
	},
);
