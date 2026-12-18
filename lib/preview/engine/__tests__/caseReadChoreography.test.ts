// Controlled count/select boundary interleaving, not a database concurrency proof.
import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f, resolveCaseListConfig } from "@/lib/__tests__/docHelpers";
import type { CaseRow, CaseStore, JsonObject } from "@/lib/case-store";
import {
	type CaseTileLayout,
	type Column,
	type ColumnVia,
	calculatedColumn,
	caseSortDistanceValue,
	columnSort,
	NAMED_TILE_SLOTS,
	namedTileSlotsSchema,
	plainColumn,
	tileCell,
	workerDistanceColumn,
} from "@/lib/domain";
import { prop, term } from "@/lib/domain/expression";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import { proseText } from "@/lib/domain/prose";
import {
	readCases,
	runningCaseSelectionQuery,
} from "../caseDataBindingHelpers";
import { previewCaseStoreOrder } from "../caseListOrder";

const APP_ID = "app-binding";
const OWNER_A = "owner-a";
function buildSyntheticRow(properties: JsonObject): CaseRow {
	return {
		case_id: "test-id",
		app_id: APP_ID,
		case_type: "patient",
		owner_id: OWNER_A,
		status: "open",
		opened_on: null,
		modified_on: null,
		closed_on: null,
		case_name: "Synthetic Case",
		external_id: null,
		parent_case_id: null,
		properties,
	};
}

describe("readCases boundary interleaving", () => {
	it.each([8, 48])(
		"projects the metres and retained Android picks for %i distances in linear work",
		async (size) => {
			const placed = NAMED_TILE_SLOTS.map((slot) =>
				plainColumn(testUuid(slot), "case_name", slot),
			);
			const distances = Array.from({ length: size }, (_, i) =>
				workerDistanceColumn(
					testUuid(`place-${i}`),
					`place_${i}`,
					`Place ${i}`,
				),
			);
			const config = resolveCaseListConfig({
				columns: [...placed, ...distances],
				searchInputs: [],
				tile: {
					namedSlots: namedTileSlotsSchema.parse(
						Object.fromEntries(
							NAMED_TILE_SLOTS.map((slot, i) => [slot, placed[i].uuid]),
						),
					),
				},
			});
			const doc = buildDoc({
				caseTypes: [
					{
						name: "patient",
						properties: distances.map(({ field, header }) => ({
							name: field,
							label: proseText(header),
							data_type: "geopoint" as const,
						})),
					},
				],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseListMenuItem: {},
						caseSearchConfig: {},
						caseListConfig: config,
					},
				],
			});
			const picks = distances
				.map(({ uuid }) => ({
					column: uuid,
					reversed: false,
				}))
				.reverse();
			const order = previewCaseStoreOrder(
				{ ...doc.modules[doc.moduleOrder[0]], caseType: "patient" },
				doc,
				config,
				"en",
				{ picks, thenListOrder: true },
				"search",
				"android",
			);
			let visits = 0;
			const workerSortFields = order.plan.workerSortFields?.map((slot) => ({
				...slot,
				get id() {
					visits++;
					return slot.id;
				},
				get ruleColumn() {
					visits++;
					return slot.ruleColumn;
				},
			}));
			if (!workerSortFields) throw new Error("Expected named tile fields");
			const querySearchResults = vi.fn<CaseStore["querySearchResults"]>(
				async () => ({ primaryCount: 0, totalRows: 0, rows: [], offset: 0 }),
			);
			await readCases(
				{
					count: vi.fn(),
					query: vi.fn(),
					queryGrouped: vi.fn(),
					querySearchResults,
				},
				{
					appId: APP_ID,
					caseType: "patient",
					caseListConfig: config,
					order: { ...order, plan: { ...order.plan, workerSortFields } },
					reading: SEARCH_READING,
					tileGrouping: "flat",
					searchPopulation: {
						heldBy: { ownerIds: [OWNER_A] },
						request: { maximum: 500 },
					},
				},
			);
			const [query] = querySearchResults.mock.calls[0];
			const metres = distances.map(({ uuid }) => caseSortDistanceValue(uuid));
			expect(query.related?.map((read) => read.distanceSortId)).toEqual(metres);
			expect(query.sort?.slice(0, size)).toMatchObject(
				metres.reverse().map((valueId) => ({ kind: "distance", valueId })),
			);
			expect(visits).toBeLessThanOrEqual(5 * workerSortFields.length);
		},
	);

	it("projects linked properties for active fields and sort keys only", async () => {
		const via: ColumnVia = [{ identifier: "parent" }];
		const hidden = { via, visibleInList: false, visibleInDetail: false };
		const name = plainColumn(testUuid("name"), "case_name", "Household", {
			via,
			visibleInDetail: false,
			tile: tileCell(0, 0, 6, 1),
		});
		const details = plainColumn(testUuid("details"), "town", "Town", {
			via,
			visibleInList: false,
			notOnList: true,
		});
		const sorted = plainColumn(testUuid("sort"), "zone", "Zone", {
			...hidden,
			sort: columnSort("asc", 0),
		});
		const filter = plainColumn(testUuid("filter"), "code", "Code", hidden);
		const off = plainColumn(testUuid("off"), "street", "Street", {
			...hidden,
			notOnList: true,
		});
		async function projected(columns: Column[], tile?: CaseTileLayout) {
			const query = vi.fn<CaseStore["query"]>().mockResolvedValue([]);
			await readCases(
				{ count: vi.fn(), query, queryGrouped: vi.fn() },
				{
					appId: APP_ID,
					caseType: "patient",
					reading: CASEDB_READING,
					tileGrouping: "flat",
					caseListConfig: resolveCaseListConfig({
						columns,
						searchInputs: [],
						...(tile && { tile }),
					}),
				},
			);
			return new Set(query.mock.calls[0][0].related?.map(({ uuid }) => uuid));
		}

		const columns = [name, details, sorted, filter, off];
		const active = new Set([name.uuid, details.uuid, sorted.uuid]);
		expect(await projected(columns)).toEqual(new Set([...active, filter.uuid]));
		expect(await projected(columns, {})).toEqual(active);

		const slots = NAMED_TILE_SLOTS.map((slot) =>
			slot === "topLeftText"
				? name
				: plainColumn(testUuid(slot), "case_name", slot),
		);
		const namedSlots = namedTileSlotsSchema.parse(
			Object.fromEntries(
				NAMED_TILE_SLOTS.map((slot, i) => [slot, slots[i].uuid]),
			),
		);
		const unplaced = plainColumn(testUuid("unplaced"), "area", "Area", {
			via,
			visibleInDetail: false,
		});
		expect(
			await projected([...slots, unplaced, details, sorted, filter, off], {
				namedSlots,
			}),
		).toEqual(active);
	});

	it("reads the linked default sort for Quick Filter even outside the named tile slots", async () => {
		const placed = NAMED_TILE_SLOTS.map((slot) =>
			plainColumn(testUuid(slot), "case_name", slot),
		);
		const town = plainColumn(testUuid("town"), "town", "Town", {
			via: [{ identifier: "parent" }],
			visibleInDetail: false,
		});
		const config = resolveCaseListConfig({
			columns: [town, ...placed],
			searchInputs: [],
			tile: {
				namedSlots: namedTileSlotsSchema.parse(
					Object.fromEntries(
						NAMED_TILE_SLOTS.map((slot, i) => [slot, placed[i].uuid]),
					),
				),
			},
		});
		const doc = buildDoc({
			caseTypes: [
				{ name: "household", properties: [{ name: "town", label: "Town" }] },
				{
					name: "patient",
					parent_type: "household",
					properties: [{ name: "case_name", label: "Name" }],
				},
			],
			modules: [
				{
					name: "Clients",
					caseType: "patient",
					caseListMenuItem: {},
					caseListConfig: config,
				},
			],
		});
		const order = previewCaseStoreOrder(
			{ ...doc.modules[doc.moduleOrder[0]], caseType: "patient" },
			doc,
			config,
			"en",
			undefined,
			"case",
			"android",
		);
		expect(
			order.plan.workerSortFields?.map((field) => field.ruleColumn),
		).toContain(town.uuid);
		const query = vi.fn<CaseStore["query"]>().mockResolvedValue([]);
		await readCases(
			{ count: vi.fn(), query, queryGrouped: vi.fn() },
			{
				appId: APP_ID,
				caseType: "patient",
				caseListConfig: config,
				reading: CASEDB_READING,
				tileGrouping: "flat",
				order,
			},
		);
		expect(query.mock.calls[0][0].related?.map((read) => read.uuid)).toEqual([
			town.uuid,
		]);
	});

	it("keeps inline result calculations out of ordinary record projections and order", async () => {
		const uuid = testUuid("result-only-village");
		const expression = term(prop("patient", "village"));
		const column = {
			...calculatedColumn(uuid, "Found in", expression),
			inlineResultProperty: true as const,
			visibleInDetail: false,
		};
		const doc = buildDoc({
			appName: "Patients",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{
							name: "village",
							label: proseText("Village"),
							data_type: "text",
						},
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: resolveCaseListConfig({
						columns: [column],
						searchInputs: [],
					}),
					forms: [
						{
							name: "Followup",
							type: "followup",
							fields: [f({ kind: "text", id: "note", label: "Note" })],
						},
					],
				},
			],
		});
		const module = doc.modules[doc.moduleOrder[0]];
		const config = module.caseListConfig;
		if (!config) throw new Error("Test case list is missing.");
		const order = previewCaseStoreOrder(
			{ ...module, caseType: "patient" },
			doc,
			config,
			"en",
			{ picks: [{ column: uuid, reversed: false }], thenListOrder: true },
		);
		const query = vi
			.fn<CaseStore["query"]>()
			.mockResolvedValue([
				{ ...buildSyntheticRow({ village: "North" }), calculated: {} },
			]);
		const ordinary = {
			appId: APP_ID,
			caseType: "patient",
			caseListConfig: config,
			order,
			reading: CASEDB_READING,
			tileGrouping: "flat" as const,
		};
		await readCases({ count: vi.fn(), query, queryGrouped: vi.fn() }, ordinary);
		expect(query).toHaveBeenCalledWith(
			expect.objectContaining({
				calculated: [],
				sort: [
					expect.objectContaining({
						expression: term(prop("patient", "case_id")),
					}),
				],
			}),
		);
		const completed = {
			...ordinary,
			reading: SEARCH_READING,
			searchPopulation: {
				heldBy: { ownerIds: [OWNER_A] },
				request: { maximum: 500 as const },
			},
		};
		expect(runningCaseSelectionQuery(completed).sort).toContainEqual(
			expect.objectContaining({ expression }),
		);
	});

	it("recounts and retries once when a delete empties the counted page", async () => {
		let backingRows = Array.from({ length: 51 }, (_, index) => ({
			...buildSyntheticRow({ name: `Patient ${index + 1}` }),
			case_id: `10000000-0000-0000-0000-${String(index + 1).padStart(12, "0")}`,
			calculated: {},
		}));
		const count = vi.fn(async () => backingRows.length);
		const query = vi.fn(async (args) => {
			if (query.mock.calls.length === 1) {
				// The store's backing population mutates after COUNT observed 51
				// rows but before the first SELECT applies its offset.
				backingRows = backingRows.slice(0, 50);
			}
			const offset = args.offset ?? 0;
			return backingRows.slice(
				offset,
				offset + (args.limit ?? backingRows.length),
			);
		});
		const racingStore = { count, query } as unknown as CaseStore;

		const result = await readCases(racingStore, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			page: { offset: 50, limit: 50 },
		});

		expect(result).toMatchObject({
			kind: "rows",
			totalCount: 50,
			pageOffset: 0,
			pageSize: 50,
		});
		if (result.kind !== "rows") return;
		expect(result.rows).toHaveLength(50);
		expect(count).toHaveBeenCalledTimes(2);
		expect(query).toHaveBeenCalledTimes(2);
		expect(query.mock.calls.map(([args]) => args.offset)).toEqual([50, 0]);
		expect(query.mock.calls.map(([args]) => args.limit)).toEqual([50, 50]);
	});
});
