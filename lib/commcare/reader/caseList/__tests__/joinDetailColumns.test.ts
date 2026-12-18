/**
 * Contract: the short and the long detail join into one set of columns by the six rules: equal
 * proposals join, an `invisible` short column joins its long partner by field and header and takes
 * that column's proposal, a list-only column is hidden from the detail, and a detail-only column is
 * not on the list, in a list of either layout. The failure it catches: a detail column lost,
 * shown on the list, or written into the list as a hidden field a worker's filter then matches.
 */
import { describe, expect, it } from "vitest";
import { literal, term } from "@/lib/domain/expression";
import { columnSort, plainColumn, tileCell } from "@/lib/domain/modules";
import { underMeter, WorkLimitReached, WorkMeter } from "../../../workMeter";
import type { ColumnProposal } from "../columns";
import {
	columnsJoinedAsRead,
	joinDetailColumns,
	sortNamedInvisibleColumns,
} from "../details";
import { patients, uuid } from "./fixtures";
import { codes, comparableList, listOf, readLists } from "./listReading";

function proposal(
	field: string,
	header: string,
	invisible = false,
): ColumnProposal {
	return {
		column: { kind: "plain", field, header },
		header: { en: header },
		texts: {},
		invisible,
		json: {} as ColumnProposal["json"],
	};
}

const instance = "search-input:results:inline";
const answers = `instance('${instance}')/input/field`;
const village = `${answers}[@name = 'village']`;
const guarded = `if(count(${answers}) > 0, ${village}, '')`;

function resultColumn(text: string): ColumnProposal {
	const base = proposal("", "Location");
	const expression = term(literal(""));
	return {
		...base,
		column: {
			kind: "calculated",
			header: "Location",
			expression,
			searchResultCalculation: { expression, searchOnly: true },
		},
		resultFormula: {
			text,
			at: { json: base.json, key: "field" },
			mode: { target: "hq-json", interpolation: "none" },
			place: { kind: "case-list", menu: 0, name: "Patients" },
			key: "schema:DetailColumn.field",
		},
	};
}

describe("joinDetailColumns", () => {
	it("keeps work linear for disjoint Search formulas under one heading", () => {
		const work = (size: number) => {
			const padding = "x".repeat(1000);
			const screen = (side: string) =>
				Array.from({ length: size }, (_, i) =>
					resultColumn(`concat('${padding}${side}${i}', ${village})`),
				);
			const short = screen("list");
			const long = screen("detail");
			const meter = new WorkMeter({ limit: 1_000_000 });
			const joined = underMeter(meter, () =>
				joinDetailColumns(short, long, undefined, undefined, instance),
			);
			expect(joined.columns).toHaveLength(size * 2);
			expect(meter.syntaxReads).toBeGreaterThan(0);
			expect(meter.syntaxReads).toBeLessThanOrEqual(size * 4);
			return meter.units;
		};
		const small = work(10);
		expect(work(80)).toBeLessThanOrEqual(small * 10);
	});

	it.each(["fallback", "condition"] as const)(
		"keeps work linear when a Search answer is nested in each %s",
		(position) => {
			const work = (depth: number) => {
				const nested = (inner: string) => {
					let formula = inner;
					for (let i = 0; i < depth; i++)
						formula =
							position === "fallback"
								? `if(true(), ${village}, ${formula})`
								: `if(${formula}, ${village}, '')`;
					return resultColumn(formula);
				};
				const short = [nested(guarded)];
				const long = [nested(village)];
				const meter = new WorkMeter({ limit: 1_000_000 });
				const joined = underMeter(meter, () =>
					joinDetailColumns(short, long, undefined, undefined, instance),
				);
				// Only the innermost call guards the answer. Missing it or
				// stripping an enclosing call would leave the columns apart.
				expect(joined.columns.map((column) => column.long)).toEqual([0]);
				return meter.units;
			};
			const small = work(24);
			expect(work(48)).toBeLessThanOrEqual(small * 2.5);
		},
	);

	it("keeps a changed row count or fallback beside a genuine Search answer guard", () => {
		const long = [
			`if(count(${answers}) >= 0, ${village}, '')`,
			`if(count(${village}) > 0, ${village}, '')`,
			`if(count(${answers}) > 0, ${village}, 'missing')`,
			`if((count(${answers}) > 0), (${village}), "")`,
		].map((formula) => resultColumn(`concat(${guarded}, ${formula})`));
		const joined = joinDetailColumns(
			[resultColumn(`concat(${village}, ${village})`)],
			long,
			undefined,
			undefined,
			instance,
		);
		expect(joined.columns[0].long).toBe(3);
	});

	it("keeps work linear for repeated candidates shared by visible and hidden columns", () => {
		const work = (size: number) => {
			const short: ColumnProposal[] = [];
			const long: ColumnProposal[] = [];
			const named = new Set<number>();
			const partners: number[] = [];
			for (let i = 0; i < size; i++) {
				long.push(proposal("notes", "Phone"));
				const start = long.length;
				long.push(
					proposal("phone", "Phone"),
					proposal("phone", "Phone"),
					proposal("phone", "Office"),
				);
				short.push(
					proposal("phone", "Office", true),
					proposal("phone", "Phone"),
					proposal("phone", "Name in Sort by", true),
				);
				named.add(short.length - 1);
				partners.push(start + 2, start, start + 1);
			}
			const meter = new WorkMeter({ limit: 100_000 });
			const joined = underMeter(meter, () =>
				joinDetailColumns(short, long, named),
			);
			const matched = joined.columns.slice(0, short.length);
			const rest = joined.columns.slice(short.length);
			expect(matched.map((one) => one.long)).toEqual(partners);
			expect(rest).toHaveLength(size);
			expect(rest.every((one) => one.notOnList)).toBe(true);
			return meter.units;
		};
		expect(work(64)).toBeLessThanOrEqual(work(8) * 10);
	});

	it("takes the first free Details column across exact, equivalent and guarded spellings", () => {
		const long = [
			resultColumn(`concat("A", ${guarded})`),
			resultColumn(`concat('A', ${village})`),
			resultColumn(`concat("A", ${village})`),
		];
		const short = [long[1], long[0], long[1], long[0]];
		const joined = joinDetailColumns(
			short,
			long,
			undefined,
			undefined,
			instance,
		);
		expect(joined.columns.map((one) => one.long)).toEqual([0, 1, 2, undefined]);
		expect(joined.columns[0].proposal).toBe(short[0]);
		expect(joinDetailColumns(short, long).columns[0].long).toBe(1);
	});

	it("keeps the source side of cond normalization and rejects unlike broken formulas", () => {
		const conditional = resultColumn("cond(true(), 'yes', 'no')");
		const printed = resultColumn("if(true(), 'yes', 'no')");
		const joined = joinDetailColumns(
			[printed, conditional, resultColumn("bad(")],
			[conditional, printed, resultColumn("broken(")],
		);
		expect(joined.columns.map((one) => one.long)).toEqual([1, 0, undefined, 2]);
	});

	it("keeps work linear for named invisible sorts and lands each on its first field", () => {
		let reads = 0;
		const columns = Array.from({ length: 64 }, (_, i) => ({
			get field() {
				reads++;
				return `p${i}`;
			},
			format: "invisible",
		}));
		const sorts = columns.map((_, i) => ({
			field: `p${i}`,
			display: { en: `Pick ${i}` },
		}));
		const named = sortNamedInvisibleColumns(
			[...columns, columns[0]],
			[...sorts, { field: "p1", display: { en: "" } }],
		);
		expect([...named]).toEqual(columns.flatMap((_, i) => (i === 1 ? [] : [i])));
		expect(reads).toBeLessThanOrEqual(columns.length * 3);
	});

	it("keeps work linear for a re-read with reversed hidden columns over the same field", () => {
		const work = (size: number) => {
			const columns = [
				plainColumn(uuid(1), "case_name", "Name"),
				...Array.from({ length: size }, (_, i) =>
					plainColumn(uuid(i + 2), "phone", `Phone ${i}`, {
						visibleInList: false,
					}),
				),
			];
			const doc = patients(columns, {
				detailOrder: columns.map(({ uuid }) => uuid).reverse(),
			});
			const meter = new WorkMeter({ limit: 100_000 });
			expect(underMeter(meter, () => columnsJoinedAsRead(doc))).toBe(doc);
			return meter.units;
		};
		expect(work(64)).toBeLessThanOrEqual(work(8) * 10);
	});

	it("honors the work limit even when every candidate has a different heading", () => {
		const fields = ["name", "age", "address"];
		const short = fields.map((field) => proposal(field, `Result ${field}`));
		const long = fields.map((field) => proposal(field, `Detail ${field}`));
		const meter = new WorkMeter({ limit: 8 });
		expect(() =>
			underMeter(meter, () => joinDetailColumns(short, long)),
		).toThrow(WorkLimitReached);
	});

	it("joins equal columns, hides a list-only one from the detail and keeps a detail-only one off the list", () => {
		const joined = joinDetailColumns(
			[proposal("case_name", "Name"), proposal("notes", "Notes")],
			[proposal("case_name", "Name"), proposal("phone", "Phone")],
		);
		expect(
			joined.columns.map((one) => [
				one.proposal.column,
				one.visibleInList,
				one.visibleInDetail,
				one.notOnList,
			]),
		).toEqual([
			[
				{ kind: "plain", field: "case_name", header: "Name" },
				undefined,
				undefined,
				undefined,
			],
			[
				{ kind: "plain", field: "notes", header: "Notes" },
				undefined,
				false,
				undefined,
			],
			[
				{ kind: "plain", field: "phone", header: "Phone" },
				false,
				undefined,
				true,
			],
		]);
		expect(joined.listOrder).toEqual([0, 1, 2]);
		expect(joined.detailOrder).toEqual([0, 2, 1]);
	});

	it("joins an invisible short column to the long column over its field that holds its header", () => {
		const joined = joinDetailColumns(
			[proposal("phone", "Phone", true)],
			[proposal("phone", "Mobile"), proposal("phone", "Phone")],
		);
		expect(
			joined.columns.map((one) => [
				one.proposal.header,
				one.visibleInList,
				one.visibleInDetail,
				one.long,
			]),
		).toEqual([
			[{ en: "Phone" }, false, undefined, 1],
			[{ en: "Mobile" }, false, undefined, 0],
		]);
	});

	// Joined, the field would print the long column's header in its own place, which the
	// export of the list it was read from does not.
	it("joins an invisible short column to no long column over its field under another header", () => {
		const joined = joinDetailColumns(
			[proposal("phone", "", true)],
			[proposal("phone", "Phone")],
		);
		expect(
			joined.columns.map((one) => [
				one.proposal.header,
				one.visibleInList,
				one.visibleInDetail,
				one.notOnList,
			]),
		).toEqual([
			[{ en: "" }, false, false, undefined],
			[{ en: "Phone" }, false, undefined, true],
		]);
	});

	it("does not join two columns whose headers differ", () => {
		const joined = joinDetailColumns(
			[proposal("notes", "Notes")],
			[proposal("notes", "Remarks")],
		);
		expect(joined.columns).toHaveLength(2);
	});
});

describe("a column the detail alone shows", () => {
	for (const tile of [false, true])
		it(`reads not on the list in a ${tile ? "tile" : "plain"} list, and writes no short field for it`, async () => {
			const name = plainColumn(
				uuid(1),
				"case_name",
				"Name",
				tile ? { tile: tileCell(0, 0, 12, 1) } : {},
			);
			const phone = plainColumn(uuid(2), "phone", "Phone", {
				visibleInList: false,
				notOnList: true,
			});
			const reading = await readLists(
				patients([name, phone], tile ? { list: { tile: {} } } : {}),
			);
			expect(codes(reading)).toEqual([]);
			const short = reading.app.modules[0]?.case_details.short.columns.map(
				(column) => column.field,
			);
			expect(short).toEqual(["name"]);
			const read = comparableList(listOf(reading)) as {
				list: { field: string; notOnList?: true }[];
			};
			expect(
				read.list.find((column) => column.field === "phone")?.notOnList,
			).toBe(true);
		});

	it("reads a tile list's hidden unsorted column back as not on the list", async () => {
		const name = plainColumn(uuid(1), "case_name", "Name", {
			tile: tileCell(0, 0, 12, 1),
		});
		const phone = plainColumn(uuid(2), "phone", "Phone", {
			visibleInList: false,
		});
		const reading = await readLists(
			patients([name, phone], { list: { tile: {} } }),
		);
		expect(codes(reading)).toEqual([]);
		const read = comparableList(listOf(reading)) as {
			list: { field: string; notOnList?: true }[];
		};
		expect(
			read.list.find((column) => column.field === "phone")?.notOnList,
		).toBe(true);
	});

	it("reads a tile list's detail-only column a sort element names as hidden with the rule", async () => {
		const name = plainColumn(uuid(1), "case_name", "Name", {
			tile: tileCell(0, 0, 12, 1),
		});
		const phone = plainColumn(uuid(2), "phone", "Phone", {
			visibleInList: false,
			sort: columnSort("asc", 0),
		});
		const reading = await readLists(
			patients([name, phone], { list: { tile: {} } }),
		);
		expect(codes(reading)).toEqual([]);
		const read = comparableList(listOf(reading)) as {
			list: { field: string; notOnList?: true; sort?: unknown }[];
		};
		const column = read.list.find((one) => one.field === "phone");
		expect(column?.notOnList).toBeUndefined();
		expect(column?.sort).toEqual(columnSort("asc", 0));
	});
});
