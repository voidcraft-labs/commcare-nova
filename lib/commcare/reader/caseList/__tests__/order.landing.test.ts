/**
 * Contract: an order rule on a column hidden from Results over a property a shown column orders
 * by its raw value prints the element the shown column's own rule prints, in a list with a tile
 * layout and in one without; the reader reads that element on the shown column it lands on, and
 * the canonical choice `order-rules-on-the-columns-they-land-on` returns that document from
 * either. The failure it catches: a canonical choice that moves a rule to a column whose rule
 * prints another export, or to one the reader does not read it on.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { localAppStringTable } from "@/lib/commcare/appStrings";
import { expandDoc } from "@/lib/commcare/expander";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, Column } from "@/lib/domain";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import { makeTranslationUnitId } from "@/lib/domain/localization";
import {
	columnSort,
	idMappingColumn,
	idMappingEntry,
	imageMapColumn,
	imageMapEntry,
	orderedColumns,
	phoneColumn,
	plainColumn,
	simpleSearchInputDef,
} from "@/lib/domain/modules";
import type { MediaAssetId } from "@/lib/domain/multimedia";
import { proseText } from "@/lib/domain/prose";
import { runValidation } from "../../../validator/runner";
import { underMeter, WorkMeter } from "../../../workMeter";
import { boundDoc } from "../../context";
import { inSpanish } from "../../menus/__tests__/menuReading";
import { rulesOnTheColumnsTheyLandOn } from "../order";
import { patients, uuid } from "./fixtures";
import { codes, emittedApp, listOf, readLists } from "./listReading";

/** Each rule in priority order with the kind of the column it is on. */
function rules(columns: readonly Column[]): unknown[] {
	return columns
		.filter((column) => column.sort !== undefined)
		.map((column) => [
			column.kind,
			"field" in column ? column.field : undefined,
			column.sort,
		]);
}

const docList = (doc: BlueprintDoc) => {
	const config = doc.modules[doc.moduleOrder[0] as string]?.caseListConfig;
	if (config === undefined) throw new Error("The document holds no list.");
	return config;
};

const listRules = (doc: BlueprintDoc) =>
	rules(orderedColumns(docList(doc), "list"));

/** The case list as HQ's import holds it: both details and the order. */
async function exportedList(doc: BlueprintDoc): Promise<unknown> {
	const app = await emittedApp(doc);
	return app.modules.map((module) => module.case_details);
}

it("moves a translated Sort by name to the first hidden field and leaves both Details headers in place", async () => {
	const first = plainColumn(uuid(2), "phone", "Home phone", {
		visibleInList: false,
	});
	const later = plainColumn(uuid(3), "phone", "Other phone", {
		visibleInList: false,
		sort: columnSort("asc", 0, undefined, "Order by phone"),
	});
	const source = makeTranslationUnitId("column", later.uuid, "sort-label");
	const target = makeTranslationUnitId("column", first.uuid, "sort-label");
	const cases = generatedWordingId(later.uuid, "caseRows", source);
	const results = generatedWordingId(later.uuid, "searchRows", source);
	const app = patients(
		[plainColumn(uuid(1), "case_name", "Name"), first, later],
		{
			searchInputs: [
				simpleSearchInputDef(uuid(4), "phone", "Phone", "text", "phone"),
			],
			search: {},
		},
	);
	const translated = inSpanish(
		produce(app, (draft) => {
			// The declared type gets case_name by default and phone from Register.
			draft.caseTypes = [{ name: "patient", properties: [] }];
		}),
		new Map([
			[source, "Ordenar por teléfono"],
			[cases, "Teléfono de la lista"],
			[results, "Teléfono de los resultados"],
			[makeTranslationUnitId("column", first.uuid, "header"), "Teléfono fijo"],
			[makeTranslationUnitId("column", later.uuid, "header"), "Otro teléfono"],
		]),
	);
	const doc = produce(translated, (draft) => {
		if (!draft.localization) throw new Error("Expected two languages.");
		const { sourceFingerprint } = draft.localization.translations.spa[source];
		const wording = (value: string) => ({
			value,
			sourceFingerprint,
			origin: "human" as const,
			review: "reviewed" as const,
			translatedFrom: "eng",
		});
		draft.localization.generatedSourceWording = {
			[cases]: wording("List phone"),
			[results]: wording("Result phone"),
		};
	});
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const table = localAppStringTable(doc, []);
	expect(Object.values(table.languages.en)).toEqual(
		expect.arrayContaining(["List phone", "Result phone"]),
	);
	expect(Object.values(table.languages.es)).toEqual(
		expect.arrayContaining([
			"Teléfono de la lista",
			"Teléfono de los resultados",
		]),
	);
	const moved = rulesOnTheColumnsTheyLandOn(doc);
	expect(docList(moved).columns[1].sort).toEqual(later.sort);
	expect(docList(moved).columns[2].sort).toBeUndefined();
	expect(moved.localization?.translations.spa[target]).toEqual(
		doc.localization?.translations.spa[source],
	);
	expect(moved.localization?.translations.spa[source]).toBeUndefined();
	for (const role of ["caseRows", "searchRows"] as const) {
		const from = generatedWordingId(later.uuid, role, source);
		const to = generatedWordingId(first.uuid, role, target);
		for (const [before, after] of [
			[
				doc.localization?.generatedSourceWording,
				moved.localization?.generatedSourceWording,
			],
			[
				doc.localization?.translations.spa,
				moved.localization?.translations.spa,
			],
		]) {
			expect(after?.[to]).toEqual(before?.[from]);
			expect(after?.[from]).toBeUndefined();
		}
	}
	expect(runValidation(moved, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	expect(expandDoc(moved).translations).toEqual(expandDoc(doc).translations);
	expect(localAppStringTable(moved, []).languages).toEqual(table.languages);
	const written = (await emittedApp(moved)).modules[0].case_details;
	expect(written.short.columns[1].header).toMatchObject({
		es: "Ordenar por teléfono",
	});
	expect(written.short.sort_elements[0].display).toMatchObject({
		es: "Ordenar por teléfono",
	});
	expect([written]).toEqual(await exportedList(doc));
	expect(rulesOnTheColumnsTheyLandOn(moved)).toBe(moved);
});

it("moves many translated sort rules in linear work", () => {
	const work = (size: number) => {
		const pairs = Array.from({ length: size }, (_, i) => [
			plainColumn(uuid(2 * i + 2), `contact_${i}`, "Contact", {
				visibleInList: false,
			}),
			plainColumn(uuid(2 * i + 3), `contact_${i}`, "Other", {
				visibleInList: false,
				sort: columnSort("asc", i, undefined, `Contact ${i}`),
			}),
		]);
		const label = (column: Column) =>
			makeTranslationUnitId("column", column.uuid, "sort-label");
		const doc = inSpanish(
			patients([plainColumn(uuid(1), "case_name", "Name"), ...pairs.flat()]),
			new Map(pairs.map(([, later], i) => [label(later), `Contacto ${i}`])),
		);
		const meter = new WorkMeter({ limit: 100_000 });
		const moved = underMeter(meter, () => rulesOnTheColumnsTheyLandOn(doc));
		expect(moved.localization?.translations.spa).toEqual(
			Object.fromEntries(
				pairs.map(([first, later]) => [
					label(first),
					doc.localization?.translations.spa[label(later)],
				]),
			),
		);
		return meter.units;
	};
	expect(work(64)).toBeLessThanOrEqual(work(8) * 10);
});

for (const tiled of [false, true])
	describe(`a rule on a hidden column after a shown one over its property, ${tiled ? "with" : "without"} a tile`, () => {
		const tile = (y: number) =>
			tiled
				? {
						tile: {
							x: 0,
							y,
							width: 12,
							height: 1,
							horizontalAlign: "left" as const,
							verticalAlign: "top" as const,
							fontSize: "medium" as const,
						},
					}
				: {};
		const list = tiled ? { list: { tile: {} } } : {};
		const onHidden = patients(
			[
				plainColumn(uuid(1), "notes", "Notes", tile(0)),
				phoneColumn(uuid(2), "notes", "Notes again", {
					visibleInList: false,
					sort: columnSort("desc", 0),
				}),
			],
			list,
		);
		const onShown = patients(
			[
				plainColumn(uuid(1), "notes", "Notes", {
					...tile(0),
					sort: columnSort("desc", 0),
				}),
				phoneColumn(uuid(2), "notes", "Notes again", { visibleInList: false }),
			],
			list,
		);

		it("prints the export the rule on the shown column prints", async () => {
			expect(await exportedList(onHidden)).toEqual(await exportedList(onShown));
		});

		it("reads either back with the rule on the shown column", async () => {
			for (const doc of [onHidden, onShown]) {
				const reading = await readLists(doc);
				expect(codes(reading)).toEqual([]);
				expect(rules(orderedColumns(listOf(reading), "list"))).toEqual([
					["plain", "notes", columnSort("desc", 0)],
				]);
			}
		});

		it("returns the rule on the shown column from either", () => {
			expect(listRules(rulesOnTheColumnsTheyLandOn(onHidden))).toEqual(
				listRules(onShown),
			);
			expect(rulesOnTheColumnsTheyLandOn(onShown)).toBe(onShown);
		});
	});

/**
 * Contract: a rule on an expression column prints the positional element `_cc_calculated_<n>`
 * of the column it is authored on, so a rule on a column hidden from Results after a shown
 * column over the same attribute-backed property prints another export than the rule on the
 * shown column, though HQ's build lands both on the shown one. The failure it catches: a
 * canonical choice that moves such a rule, or a reading that reads it on the column it lands
 * on, so a first publish of the reading rewrites the element's `field`.
 */
describe("a rule on a hidden expression column after a shown one over case_id", () => {
	const placed = (onHidden: boolean) =>
		patients([
			plainColumn(uuid(1), "case_name", "Name"),
			plainColumn(uuid(2), "case_id", "Record ID", {
				...(!onHidden && { sort: columnSort("asc", 0) }),
			}),
			plainColumn(uuid(3), "case_id", "Record order", {
				visibleInList: false,
				...(onHidden && { sort: columnSort("asc", 0) }),
			}),
		]);
	const onHidden = placed(true);
	const onShown = placed(false);

	it("prints the position of the column the rule is on", async () => {
		expect(await elementFields(onShown)).toEqual([["_cc_calculated_1"]]);
		expect(await elementFields(onHidden)).toEqual([["_cc_calculated_2"]]);
	});

	/** Each rule with the header of the column it is on and whether Results shows it. */
	const placement = (columns: readonly Column[]) =>
		columns
			.filter((column) => column.sort !== undefined)
			.map((column) => [
				column.header,
				column.visibleInList !== false,
				column.sort,
			]);

	it("reads each back with the rule where it is", async () => {
		expect(placement(docList(onHidden).columns)).not.toEqual(
			placement(docList(onShown).columns),
		);
		for (const doc of [onHidden, onShown]) {
			const reading = await readLists(doc);
			expect(codes(reading)).toEqual([]);
			expect(placement(orderedColumns(listOf(reading), "list"))).toEqual(
				placement(orderedColumns(docList(doc), "list")),
			);
		}
	});

	it("leaves either as it is", () => {
		expect(rulesOnTheColumnsTheyLandOn(onHidden)).toBe(onHidden);
		expect(rulesOnTheColumnsTheyLandOn(onShown)).toBe(onShown);
	});
});

/** The codes of the ownership rule's findings on a document. */
const ownershipCodes = (doc: BlueprintDoc) =>
	runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)
		.map((finding) => finding.code)
		.filter((code) => code === "CASE_LIST_SORT_PROPERTY_AMBIGUOUS");

/** The `field` of each sort element a document's export writes. */
const elementFields = async (doc: BlueprintDoc) =>
	(await emittedApp(doc)).modules.map((module) =>
		module.case_details.short.sort_elements.map((element) => element.field),
	);

/** Each rule with the header of the column it is on. */
const ruledHeaders = (columns: readonly Column[]) =>
	columns
		.filter((column) => column.sort !== undefined)
		.map((column) => [column.header, column.sort]);

/** Two shown ID mappings over `case_id` after a name column, the rule on the one `ruled` names. */
function idMappings(ruled: 2 | 3, laterValues = ["open", "closed"]) {
	return patients([
		plainColumn(uuid(1), "case_name", "Name"),
		idMappingColumn(
			uuid(2),
			"case_id",
			"Status",
			[idMappingEntry("open", "Open"), idMappingEntry("closed", "Closed")],
			ruled === 2 ? { sort: columnSort("asc", 0) } : {},
		),
		idMappingColumn(
			uuid(3),
			"case_id",
			"Status again",
			laterValues.map((value) => idMappingEntry(value, value.toUpperCase())),
			ruled === 3 ? { sort: columnSort("asc", 0) } : {},
		),
	]);
}

/**
 * Contract: a rule on a shown ID mapping over the case's id, an expression column on HQ's wire
 * (`EXPRESSION_ONLY_COLUMN_PROPERTIES`), after another shown
 * ID mapping over it with the same values, prints the positional element of its own column, and
 * the ownership rule admits it there, since both order by one table; the reader reads each
 * placement back where it is and the landing row moves neither. The failure it catches: a
 * reading that reads the rule on the earlier mapping, the column it lands on, so a first publish
 * rewrites the element's `field`.
 */
describe("a rule on the later of two shown ID mappings over the case's id with one table", () => {
	const onLater = idMappings(3);
	const onEarlier = idMappings(2);

	it("is admitted on either and prints the position of the column it is on", async () => {
		expect(ownershipCodes(onLater)).toEqual([]);
		expect(ownershipCodes(onEarlier)).toEqual([]);
		expect(await elementFields(onEarlier)).toEqual([["_cc_calculated_1"]]);
		expect(await elementFields(onLater)).toEqual([["_cc_calculated_2"]]);
	});

	it("reads each back with the rule where it is", async () => {
		for (const doc of [onLater, onEarlier]) {
			const reading = await readLists(doc);
			expect(codes(reading)).toEqual([]);
			expect(ruledHeaders(orderedColumns(listOf(reading), "list"))).toEqual(
				ruledHeaders(orderedColumns(docList(doc), "list")),
			);
		}
	});

	it("leaves either as it is", () => {
		expect(rulesOnTheColumnsTheyLandOn(onLater)).toBe(onLater);
		expect(rulesOnTheColumnsTheyLandOn(onEarlier)).toBe(onEarlier);
	});
});

/**
 * Contract: where the column a positional element names orders by another table than the column
 * the element lands on, which the ownership rule refuses in a Nova document, a source that stores
 * the element (an app made in HQ) is read with the rule on the column it lands on, a document the
 * rule admits. The failure it catches: a reading that puts the rule on the named column, which
 * the commit gate then refuses.
 */
describe("a positional element naming an ID mapping with another table than its landing", () => {
	const named = idMappings(3, ["closed", "open"]);
	const landing = idMappings(2, ["closed", "open"]);

	it("reads the rule on the column it lands on", async () => {
		expect(ownershipCodes(named)).toEqual([
			"CASE_LIST_SORT_PROPERTY_AMBIGUOUS",
		]);
		expect(ownershipCodes(landing)).toEqual([]);
		const reading = await readLists(landing, {
			edit: (app) => {
				const [element] =
					app.modules[0]?.case_details.short.sort_elements ?? [];
				if (element === undefined) throw new Error("The export holds no rule.");
				element.field = "_cc_calculated_2";
			},
		});
		expect(codes(reading)).toEqual([]);
		const read = listOf(reading);
		expect(ruledHeaders(orderedColumns(read, "list"))).toEqual([
			["Status", columnSort("asc", 0)],
		]);
	});
});

const icon = testUuid("asset-status-icon") as unknown as MediaAssetId;

/** Two shown image maps over `case_id` with one set of values after a name column, the rule on
 *  the one `ruled` names. */
function idImages(ruled: 2 | 3) {
	return patients([
		plainColumn(uuid(1), "case_name", "Name"),
		imageMapColumn(
			uuid(2),
			"case_id",
			"Status",
			[imageMapEntry("open", icon)],
			ruled === 2 ? { sort: columnSort("asc", 0) } : {},
		),
		imageMapColumn(
			uuid(3),
			"case_id",
			"Status again",
			[imageMapEntry("open", icon)],
			ruled === 3 ? { sort: columnSort("asc", 0) } : {},
		),
	]);
}

/**
 * Contract: an image map over the case's id is an expression column, so a rule on
 * the later of two with one set of values prints its own position, and both order by one table
 * where the export carries the media manifest that writes them as images; the reader reads the
 * rule where it is. Exported with no manifest, each map with entries is a plain column over the
 * property, and the reader proposes plain columns, which order by the property alike; the
 * reading prints that export back. The failure it catches: `orderKeyClass` keying an image map
 * apart from the plan's key for it, so a reading moves a rule the export names by position.
 */
describe("a rule on the later of two shown image maps over the case's id with one table", () => {
	const onLater = idImages(3);
	const onEarlier = idImages(2);

	it("is admitted on either and prints the position of the column it is on", async () => {
		expect(ownershipCodes(onLater)).toEqual([]);
		expect(ownershipCodes(onEarlier)).toEqual([]);
		expect(await elementFields(onEarlier)).toEqual([["_cc_calculated_1"]]);
		expect(await elementFields(onLater)).toEqual([["_cc_calculated_2"]]);
	});

	it("reads each back with the rule where it is, under a media manifest", async () => {
		for (const doc of [onLater, onEarlier]) {
			const reading = await readLists(doc, { media: true });
			expect(codes(reading)).toEqual([]);
			expect(ruledHeaders(orderedColumns(listOf(reading), "list"))).toEqual(
				ruledHeaders(orderedColumns(docList(doc), "list")),
			);
			expect(
				listOf(reading).columns.filter((one) => one.kind === "image-map"),
			).toHaveLength(2);
		}
	});

	it("reads each export with no manifest as plain columns, the rule where it is", async () => {
		for (const doc of [onLater, onEarlier]) {
			const reading = await readLists(doc);
			expect(codes(reading)).toEqual([]);
			const read = listOf(reading);
			expect(
				read.columns.map((one) =>
					one.kind === "plain" ? one.field : one.kind,
				),
			).toEqual(["case_name", "case_id", "case_id"]);
			expect(ruledHeaders(orderedColumns(read, "list"))).toEqual(
				ruledHeaders(orderedColumns(docList(doc), "list")),
			);
			expect(await exportedList(boundDoc(reading.ctx))).toEqual(
				await exportedList(doc),
			);
		}
	});

	it("leaves either as it is", () => {
		expect(rulesOnTheColumnsTheyLandOn(onLater)).toBe(onLater);
		expect(rulesOnTheColumnsTheyLandOn(onEarlier)).toBe(onEarlier);
	});
});

/** Two shown plain columns over `status`, whose catalog entry names its choices, after a name
 *  column, the rule on the one `ruled` names. */
function statusLabels(ruled: 2 | 3): BlueprintDoc {
	const doc = patients([
		plainColumn(uuid(1), "case_name", "Name"),
		plainColumn(
			uuid(2),
			"status",
			"Status",
			ruled === 2 ? { sort: columnSort("asc", 0) } : {},
		),
		plainColumn(
			uuid(3),
			"status",
			"Status again",
			ruled === 3 ? { sort: columnSort("asc", 0) } : {},
		),
	]);
	return produce(doc, (draft) => {
		draft.caseTypes = [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{
						name: "status",
						label: proseText("Status"),
						data_type: "single_select",
						options: [
							{ value: "open", label: proseText("Open") },
							{ value: "closed", label: proseText("Closed") },
						],
					},
				],
			},
		];
	});
}

/**
 * Contract: a shown plain column over an attribute-backed property whose catalog entry names
 * choices shows the choices' labels, an expression column, so a rule on the later of two prints
 * its own position, and both order by the labels; the reader reads each as its label projection
 * (`orderKeyClass`'s `option-label` class) and the rule where it is. The failure it catches: the
 * two read as orderings apart, so the rule is read on the earlier column and a first publish
 * rewrites the element.
 */
describe("a rule on the later of two shown label columns over status", () => {
	const onLater = statusLabels(3);
	const onEarlier = statusLabels(2);

	it("is admitted on either and prints the position of the column it is on", async () => {
		expect(ownershipCodes(onLater)).toEqual([]);
		expect(ownershipCodes(onEarlier)).toEqual([]);
		expect(await elementFields(onEarlier)).toEqual([["_cc_calculated_1"]]);
		expect(await elementFields(onLater)).toEqual([["_cc_calculated_2"]]);
	});

	it("reads each back with the rule where it is", async () => {
		for (const doc of [onLater, onEarlier]) {
			const reading = await readLists(doc);
			expect(codes(reading)).toEqual([]);
			expect(ruledHeaders(orderedColumns(listOf(reading), "list"))).toEqual(
				ruledHeaders(orderedColumns(docList(doc), "list")),
			);
			expect(await exportedList(boundDoc(reading.ctx))).toEqual(
				await exportedList(doc),
			);
		}
	});
});
