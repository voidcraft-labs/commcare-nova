/**
 * Contract: a column the detail does not show, or that is not on the list, has no place in that
 * screen's detail, so a document that holds it anywhere in that screen's order prints what the
 * canonical choice `columns-off-a-screen-last-in-its-order` returns, and the reading of Nova's
 * export holds the canonical order. The failure it catches: a column off the detail held at its
 * authored place in the detail order, which no export carries, with no canonical choice naming the
 * pair; a canonical choice that changes what the export prints or moves a column a screen shows.
 */
import { expect, it } from "vitest";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, CaseTileLayout, Column } from "@/lib/domain";
import { eq, prop, term } from "@/lib/domain/expression";
import { makeTranslationUnitId } from "@/lib/domain/localization";
import {
	calculatedColumn,
	columnSort,
	NAMED_TILE_SLOTS,
	phoneColumn,
	plainColumn,
	tileCell,
} from "@/lib/domain/modules";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { underMeter, WorkMeter } from "../../../workMeter";
import { READER_CANONICAL_CHOICES } from "../../assemble";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { inSpanish } from "../../menus/__tests__/menuReading";
import {
	caseListReadings,
	columnsJoinedAsRead,
	columnsOffAScreenLast,
} from "../details";
import { patients, uuid } from "./fixtures";
import { codes, emittedApp, listOf, readLists } from "./listReading";

const shown = plainColumn(uuid(1), "case_name", "Name");
const offDetail: Column = {
	...plainColumn(uuid(2), "notes", "Notes"),
	visibleInDetail: false,
};
const offList: Column = {
	...plainColumn(uuid(3), "phone", "Phone"),
	visibleInList: false,
	notOnList: true,
};
const both = plainColumn(uuid(4), "dob", "Born");

function authored(): BlueprintDoc {
	return patients([shown, offDetail, offList, both], {
		listOrder: [uuid(3), uuid(2), uuid(1), uuid(4)],
		detailOrder: [uuid(2), uuid(4), uuid(3), uuid(1)],
	});
}

async function readCaseIds(base: BlueprintDoc) {
	const doc = editDoc(base, (draft) => {
		draft.caseTypes = [{ name: "patient", properties: [] }];
	});
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const reading = await readLists(doc, {
		input: (input) => ({
			...input,
			resolver: matchingResolver(
				doc.appId,
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
		}),
	});
	expect(codes(reading)).toEqual([]);
	const chosen = READER_CANONICAL_CHOICES.reduce(
		(current, rule) => rule.apply(current),
		doc,
	);
	return {
		wire: reading.app.modules[0].case_details,
		lists: [
			listOf(reading),
			chosen.modules[chosen.moduleOrder[0]].caseListConfig,
		],
	};
}

it.each(["cached", "invisible", "invisible formatted text"])(
	"matches the printed case ID kind when the short field is %s",
	async (mode) => {
		const id = term(prop("patient", "case_id"));
		const detail = calculatedColumn(uuid(41), "Detail ID", id, {
			visibleInList: false,
			notOnList: true,
		});
		const short = {
			...calculatedColumn(uuid(42), "List ID", id, {
				visibleInList: mode === "cached",
				visibleInDetail: false,
			}),
			...(mode === "invisible formatted text"
				? { showAs: "formatted-text" as const }
				: { loadBehavior: "cache" as const }),
		};
		const doc = patients(
			mode === "cached" ? [shown, detail, short] : [shown, short],
			{
				list: { optimizations: true },
			},
		);
		const { wire, lists } = await readCaseIds(doc);
		const printed = wire.short.columns[1];
		expect(printed.field).toBe("@case_id");
		expect(printed.optimization).toBe(mode === "cached" ? "cache" : undefined);
		for (const list of lists) {
			const second = list?.columns.find((column) => column.uuid === short.uuid);
			if (mode === "cached") {
				expect(second).toMatchObject({
					kind: "calculated",
					loadBehavior: "cache",
				});
				expect(
					list?.columns.find((column) => column.uuid === detail.uuid),
				).toMatchObject({
					kind: "plain",
					field: "case_id",
				});
			} else {
				expect(second).toMatchObject({ kind: "plain", field: "case_id" });
				expect(second).not.toHaveProperty("loadBehavior");
				expect(second).not.toHaveProperty("showAs");
			}
		}
	},
);

it.each(["Results", "Details"])(
	"keeps the cached ID and Reference identities when %s prints a separate invisible ID",
	async (screen) => {
		const order = screen === "Details";
		const cached = {
			...calculatedColumn(
				uuid(42),
				"Cached",
				term(prop("patient", "case_id")),
				order ? {} : { visibleInList: false },
			),
			loadBehavior: "cache" as const,
		};
		const reference = plainColumn(
			uuid(43),
			"case_id",
			"Reference",
			order ? { visibleInList: false, notOnList: true } : {},
		);
		const doc = patients([shown, cached, reference], {
			list: {
				optimizations: true,
				...(order && {
					detailTabs: [
						{
							uuid: uuid(44),
							title: "Patients",
							startColumnUuid: shown.uuid,
							rowSource: {
								kind: "records" as const,
								rows: {
									kind: "cases" as const,
									source: "casedb" as const,
									where: [
										eq(
											{ kind: "case-row-type" },
											{ kind: "case-type", caseType: "patient" },
										),
									],
								},
							},
							orderFields: [cached.uuid],
						},
					],
				}),
			},
		});
		const { wire, lists } = await readCaseIds(doc);
		const raw = (order ? wire.long : wire.short).columns[1];
		expect(raw).toMatchObject({ field: "@case_id", format: "invisible" });
		expect(raw.optimization).toBeUndefined();
		expect((order ? wire.short : wire.long).columns[1]).toMatchObject({
			field: "@case_id",
			optimization: "cache",
		});
		for (const list of lists) {
			expect(list?.columns).toHaveLength(4);
			const hidden = list?.columns[order ? 2 : 1];
			expect(hidden).toMatchObject({
				kind: "plain",
				field: "case_id",
				header: "Cached",
				visibleInList: false,
			});
			expect(hidden?.uuid).not.toBe(cached.uuid);
			expect(hidden?.uuid).not.toBe(reference.uuid);
			expect(list?.columns[order ? 1 : 3]).toMatchObject({
				uuid: cached.uuid,
				kind: "calculated",
				loadBehavior: "cache",
			});
			expect(list?.columns[order ? 3 : 2]).toEqual(reference);
			if (order)
				expect(list?.detailTabs).toMatchObject([
					{ uuid: uuid(44), orderFields: [hidden?.uuid] },
				]);
		}
		expect(lists[0]?.listColumnOrder).toEqual(lists[1]?.listColumnOrder);
		expect(lists[0]?.detailColumnOrder).toEqual(lists[1]?.detailColumnOrder);
	},
);

async function details(doc: BlueprintDoc) {
	return (await emittedApp(doc)).modules.map((module) => module.case_details);
}

it("puts each column a screen does not show last in that screen's order", async () => {
	const doc = authored();
	const chosen = columnsOffAScreenLast(doc);
	const config = chosen.modules[chosen.moduleOrder[0] ?? ""]?.caseListConfig;
	expect(config?.listColumnOrder).toEqual([uuid(2), uuid(1), uuid(4), uuid(3)]);
	expect(config?.detailColumnOrder).toEqual([
		uuid(4),
		uuid(3),
		uuid(1),
		uuid(2),
	]);
	expect(await details(chosen)).toEqual(await details(doc));
	expect(columnsOffAScreenLast(chosen)).toBe(chosen);
});

it("reads Nova's export of either order as the canonical one", async () => {
	const doc = authored();
	const chosen = columnsOffAScreenLast(doc);
	const reading = await readLists(doc);
	expect(codes(reading)).toEqual([]);
	const read = listOf(reading);
	const fieldOf = (order: readonly string[], columns: readonly Column[]) =>
		order.map(
			(id) =>
				(columns.find((one) => one.uuid === id) as { field?: string }).field,
		);
	const want = chosen.modules[chosen.moduleOrder[0] ?? ""]?.caseListConfig;
	if (want === undefined) throw new Error("The fixture holds no case list.");
	expect(fieldOf(read.listColumnOrder, read.columns)).toEqual(
		fieldOf(want.listColumnOrder, want.columns),
	);
	expect(fieldOf(read.detailColumnOrder, read.columns)).toEqual(
		fieldOf(want.detailColumnOrder, want.columns),
	);
});

it("preserves named Results positions and Details cells when an off-list twin swaps identities", async () => {
	const offListTwin: Column = {
		...plainColumn(uuid(21), "case_name", "Details only"),
		visibleInList: false,
		notOnList: true,
	};
	const namedColumns = NAMED_TILE_SLOTS.map((slot, index) =>
		plainColumn(uuid(index + 22), index === 0 ? "case_name" : "notes", slot),
	);
	const namedSlots = Object.fromEntries(
		NAMED_TILE_SLOTS.map((slot, index) => [slot, namedColumns[index].uuid]),
	) as NonNullable<CaseTileLayout["namedSlots"]>;
	const doc = patients([offListTwin, ...namedColumns], {
		list: {
			tile: { namedSlots },
			detailTile: {
				cells: Object.fromEntries(
					[offListTwin, ...namedColumns].map((column, index) => [
						column.uuid,
						tileCell(0, index, 12, 1),
					]),
				),
			},
		},
	});
	const chosen = columnsOffAScreenLast(doc);
	const config = chosen.modules[chosen.moduleOrder[0]]?.caseListConfig;
	expect(config?.tile?.namedSlots?.[NAMED_TILE_SLOTS[0]]).toBe(
		offListTwin.uuid,
	);
	expect(config?.detailTile?.cells[offListTwin.uuid]).toEqual(
		tileCell(0, 1, 12, 1),
	);
	expect(await details(chosen)).toEqual(await details(doc));
});

it("preserves independent Details cells when identical displayed columns join in a different order", async () => {
	const first = {
		...plainColumn(uuid(41), "case_name", "Name"),
		tile: tileCell(0, 0, 12, 1),
	};
	const second = {
		...plainColumn(uuid(42), "case_name", "Name"),
		tile: tileCell(0, 1, 12, 1),
	};
	const doc = patients([first, second], {
		detailOrder: [second.uuid, first.uuid],
		list: {
			tile: {},
			detailTile: {
				cells: {
					[first.uuid]: tileCell(0, 4, 12, 1),
					[second.uuid]: tileCell(0, 2, 12, 1),
				},
			},
		},
	});
	const joined = columnsJoinedAsRead(doc);
	expect(joined).not.toBe(doc);
	expect(await details(joined)).toEqual(await details(doc));
});

it("keeps a translated sort-only column when tiled fields join in reverse", () => {
	const first = plainColumn(uuid(41), "case_name", "Name", {
		tile: tileCell(0, 0, 12, 1),
	});
	const second = plainColumn(uuid(42), "case_name", "Name", {
		tile: tileCell(0, 1, 12, 1),
	});
	const hidden = plainColumn(uuid(43), "phone", "Phone", {
		visibleInList: false,
		visibleInDetail: false,
		sort: columnSort("asc", 0, undefined, "Phone"),
	});
	const label = makeTranslationUnitId("column", hidden.uuid, "sort-label");
	const doc = inSpanish(
		patients([first, second, hidden], {
			detailOrder: [second.uuid, first.uuid, hidden.uuid],
			list: { tile: {} },
		}),
		new Map([[label, "Teléfono"]]),
	);
	const joined = columnsJoinedAsRead(doc);
	expect(joined).not.toBe(doc);
	const config = joined.modules[joined.moduleOrder[0]].caseListConfig;
	expect(config?.columns.at(-1)).toEqual(hidden);
	expect(joined.localization?.translations.spa[label]?.value).toBe("Teléfono");
});

it.each([false, true])(
	"keeps the short field's translated Sort by name beside another Details header (own Details column retained: %s)",
	async (keepOwn) => {
		// A different Details format gives the joined field its partner's identity.
		const partner = keepOwn
			? phoneColumn(offList.uuid, "phone", "Phone", {
					visibleInList: false,
					notOnList: true,
				})
			: offList;
		const hidden = plainColumn(uuid(43), "phone", "Other phone", {
			visibleInList: false,
			...(!keepOwn && { visibleInDetail: false }),
			sort: columnSort("asc", 0, undefined, "Order by phone"),
		});
		const label = makeTranslationUnitId("column", hidden.uuid, "sort-label");
		const header = makeTranslationUnitId("column", partner.uuid, "header");
		const own = makeTranslationUnitId("column", hidden.uuid, "header");
		const texts = new Map([
			[label, "Ordenar por teléfono"],
			[header, "Teléfono"],
		]);
		if (keepOwn) texts.set(own, "Otro teléfono");
		const doc = inSpanish(
			patients([shown, hidden, partner], {
				detailOrder: [shown.uuid, partner.uuid, hidden.uuid],
			}),
			texts,
		);
		const joined = columnsJoinedAsRead(columnsOffAScreenLast(doc));
		const config = joined.modules[doc.moduleOrder[0]].caseListConfig;
		expect(config?.columns.map((column) => column.header)).toEqual(
			keepOwn ? ["Name", "Phone", "Other phone"] : ["Name", "Phone"],
		);
		const before = doc.localization?.translations.spa;
		const moved = makeTranslationUnitId("column", partner.uuid, "sort-label");
		expect(joined.localization?.translations.spa).toEqual(
			keepOwn
				? {
						[moved]: before?.[label],
						[header]: before?.[header],
						[own]: before?.[own],
					}
				: { [label]: before?.[label], [own]: before?.[header] },
		);
		const written = await details(joined);
		expect(written[0].short.columns[1].header).toMatchObject({
			es: "Ordenar por teléfono",
		});
		expect(written[0].short.sort_elements[0].display).toMatchObject({
			es: "Ordenar por teléfono",
		});
		expect(written[0].long.columns[1].header).toMatchObject({ es: "Teléfono" });
		expect(written).toEqual(await details(doc));
	},
);

it("visits joined field positions in linear work when checking both saved screens", async () => {
	const visits = async (size: number) => {
		const columns = Array.from({ length: size }, (_, index) =>
			plainColumn(uuid(100 + index), "phone", `Phone ${index}`),
		);
		const readingOrder = columns.map(({ uuid }) => uuid);
		let count = 0;
		const result = await readLists(
			patients(columns, {
				listOrder: readingOrder,
				detailOrder: [...readingOrder].reverse(),
			}),
			{
				afterBinding(ctx) {
					const [reading] = caseListReadings(ctx).values();
					const joined = reading.joined.columns;
					expect(joined).toHaveLength(size);
					// Count the reader's lookups, independent of the runtime of
					// one comparison or the shape of the array's search method.
					for (const [index, field] of joined.entries()) {
						joined[index] = {
							...field,
							get short() {
								count++;
								return field.short;
							},
							get long() {
								count++;
								return field.long;
							},
						};
					}
				},
			},
		);
		expect(codes(result)).toEqual([]);
		expect(listOf(result).columns).toHaveLength(size);
		expect(count).toBeGreaterThanOrEqual(size * 2);
		return count;
	};
	expect(await visits(64)).toBeLessThanOrEqual((await visits(8)) * 10);
});

it("remaps translated columns and tab anchors in linear work when repeated headings join in reverse", () => {
	const header = (column: Column) =>
		makeTranslationUnitId("column", column.uuid, "header");
	const work = (size: number) => {
		// The identical Phone columns join in Details order. The Notes
		// columns exist only there and take their identities in that order.
		const phones = Array.from({ length: size }, (_, i) =>
			plainColumn(uuid(100 + i), "phone", "Phone"),
		);
		const notes = Array.from({ length: size }, (_, i) =>
			plainColumn(uuid(200 + i), "notes", "Notes", {
				visibleInList: false,
				notOnList: true,
			}),
		);
		const columns = [shown, ...phones, ...notes];
		const order = columns.map(({ uuid }) => uuid);
		const fields = [shown, ...phones.slice().reverse()];
		const detailsOrder = [...fields, ...notes.slice().reverse()];
		const last = notes[size - 1].uuid;
		const rows = {
			uuid: uuid(500),
			title: "History",
			startColumnUuid: last,
			rowSource: {
				kind: "records" as const,
				rows: {
					kind: "cases" as const,
					source: "casedb" as const,
					where: [
						eq(
							{ kind: "case-row-type" },
							{ kind: "case-type", caseType: "patient" },
						),
					],
				},
			},
			orderFields: [last],
		};
		const tabs = fields.map((column, i) => ({
			uuid: uuid(300 + i),
			title: `Contact ${i}`,
			startColumnUuid: column.uuid,
		}));
		const title = makeTranslationUnitId("detail-tab", rows.uuid, "title");
		const texts = new Map([
			[header(shown), "Nombre"],
			[title, "Historial"],
		]);
		for (const phone of phones) texts.set(header(phone), "Teléfono");
		notes.forEach((note, i) => {
			texts.set(header(note), `Nota ${i}`);
		});
		const doc = inSpanish(
			patients(columns, {
				listOrder: order,
				detailOrder: detailsOrder.map((one) => one.uuid),
				list: { detailTabs: [...tabs, rows] },
			}),
			texts,
		);
		const meter = new WorkMeter({ limit: 100_000 });
		const joined = underMeter(meter, () =>
			columnsJoinedAsRead(columnsOffAScreenLast(doc)),
		);
		const config = joined.modules[doc.moduleOrder[0]].caseListConfig;
		expect(joined).not.toBe(doc);
		expect(config?.listColumnOrder).toEqual(order);
		expect(config?.detailColumnOrder).toEqual(order);
		expect(config?.detailTabs).toEqual([
			...tabs.map((tab, i) => ({ ...tab, startColumnUuid: order[i] })),
			{
				...rows,
				startColumnUuid: notes[0].uuid,
				orderFields: [notes[0].uuid],
			},
		]);
		const before = doc.localization?.translations.spa;
		const after = joined.localization?.translations.spa;
		expect(after?.[title]?.value).toBe("Historial");
		expect(after?.[header(shown)]?.value).toBe("Nombre");
		notes.forEach((note, i) => {
			expect(before?.[header(note)]?.value).toBe(`Nota ${i}`);
			const source = notes[size - i - 1];
			expect(after?.[header(note)]).toEqual(before?.[header(source)]);
		});
		expect(columnsJoinedAsRead(joined)).toBe(joined);
		if (size === 8) {
			expect(columnsJoinedAsRead(doc)).toEqual(joined);
			const assembled = READER_CANONICAL_CHOICES.reduce(
				(current, choice) => choice.apply(current),
				doc,
			);
			expect(
				assembled.modules[doc.moduleOrder[0]].caseListConfig?.detailTabs,
			).toEqual(config?.detailTabs);
			expect(assembled.localization?.translations.spa).toEqual(after);
		}
		return meter.units;
	};
	expect(work(64)).toBeLessThanOrEqual(work(8) * 10);
});
