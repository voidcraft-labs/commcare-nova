import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { lookupAppFixture } from "@/lib/commcare/__tests__/lookupAppFixtures";
import { lookupSelectSourceRowFindings } from "@/lib/commcare/lookup/selectSourceRows";
import { proseText } from "@/lib/domain";
import { and, eq, formField, tableColumn } from "@/lib/domain/expression";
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
				[value.id]: "shared",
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
				atom.slot.kind === "cell" && atom.slot.columnId === province.id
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
		const edited = structuredClone(doc);
		const changed = edited.fields[field.uuid];
		if (changed.kind !== "single_select")
			throw new Error("The district choice changed kind.");
		changed.optionsSource = {
			kind: "query",
			rows: { kind: "table-rows", tableId: table.id, where: [...predicates] },
			rowValue: rowColumn(code),
			rowLabel: rowColumn(label),
		};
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

it.each([false, true])(
	"checks a prefix over a sparse repeated column without opening unrelated large attributes (indexed %s)",
	async (indexed) => {
		const { table, rows, context } = lookupAppFixture(false, true);
		const [code, alias, district] = table.columns;
		if (!indexed) delete alias.index;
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
														term: { kind: "literal", value: "north" },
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
					[code.id]: i === 0 ? "excluded code" : "shared",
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
				: [["duplicate", 2, [2, 3]]],
		);
	},
);
