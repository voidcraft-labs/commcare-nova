// What a device's entity holds for a calculated value and a property, the
// path it holds for an uploaded image, and which order terms tie as the case
// store compares them: the pure pieces the list filter reads its fields and
// its ties through.

import { describe, expect, it } from "vitest";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	editDoc,
	f,
	resolveCaseListConfig,
} from "@/lib/__tests__/docHelpers";
import {
	type CalculatedSort,
	type CaseListOrderOptions,
	calculatedColumn,
	caseListOrderPlan,
	columnSort,
	linkColumn,
	proseText,
} from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression";
import { caseListRawText } from "@/lib/preview/columnDisplay";
import type { CaseRowWithCalculated } from "@/lib/preview/engine/caseDataBindingTypes";
import {
	calculatedDeviceText,
	caseListFilterContext,
	caseListFilterFields,
	caseListFilterLoading,
	installedImageReferences,
	mediaImageReference,
	orderTermsTie,
} from "@/lib/preview/engine/caseListFilterFields";

describe("a calculated value as a device's entity holds it", () => {
	it("is XPath's string of a yes/no, never the cell's Yes or No", () => {
		expect(calculatedDeviceText(true, undefined)).toBe("true");
		expect(calculatedDeviceText(false, undefined)).toBe("false");
	});

	it("is a number as Core prints a Double", () => {
		expect(calculatedDeviceText(3, undefined)).toBe("3");
		expect(calculatedDeviceText(2.5, undefined)).toBe("2.5");
		expect(calculatedDeviceText(0, undefined)).toBe("0");
	});

	it("is the ISO day of a date, and the day of a date and time's moment", () => {
		expect(
			calculatedDeviceText(new Date("2026-05-06T00:00:00.000Z"), "date"),
		).toBe("2026-05-06");
		const moment = new Date("2026-05-06T12:00:00.000Z");
		const local = `${moment.getFullYear()}-${String(moment.getMonth() + 1).padStart(2, "0")}-${String(moment.getDate()).padStart(2, "0")}`;
		expect(calculatedDeviceText(moment, "datetime")).toBe(local);
	});

	it("is blank where Preview holds no value", () => {
		expect(calculatedDeviceText(null, undefined)).toBe("");
		expect(calculatedDeviceText(undefined, undefined)).toBe("");
	});
});

const row: CaseRowWithCalculated = {
	case_id: "a",
	case_type: "client",
	case_name: "Amina",
	app_id: "app",
	owner_id: "worker",
	status: "open",
	opened_on: null,
	modified_on: null,
	closed_on: null,
	external_id: null,
	parent_case_id: null,
	properties: { tags: ["vip", "follow_up"] },
	calculated: {},
};

describe("a property as a device holds it", () => {
	it("joins a multi select's tokens with one space, never as JSON", () => {
		expect(caseListRawText(row, "tags")).toBe("vip follow_up");
		expect(caseListRawText(row, "missing")).toBe("");
	});
});

describe("faster loading on wide lists", () => {
	const options: CaseListOrderOptions = {
		mediaOn: true,
		calculatedType: () => undefined,
		expressionText: (column) => column.uuid,
	};

	it.each([8, 48])(
		"distinguishes %i links from their sort carriers in one pass over the slots",
		(size) => {
			const links = Array.from({ length: size }, (_, i) => ({
				...linkColumn(testUuid(`link-${i}`), `url_${i}`, "Site", "Open", {
					sort: columnSort("asc", i),
				}),
				loadBehavior: "cache" as const,
			}));
			const config = resolveCaseListConfig({
				columns: links,
				searchInputs: [],
				optimizations: true,
			});
			const plan = caseListOrderPlan(config, [], options);
			expect(plan.carriers).toHaveLength(size);
			// Every carrier survived. Only half the unranked fields survived.
			// Both share an ID, and either can come last.
			let visits = 0;
			const workerSortFields = plan.carriers.flatMap(({ column, rule }, i) => {
				const ranks = i % 2 ? [rule.order] : [rule.order, undefined];
				if (i % 4 === 0) ranks.reverse();
				return ranks.map((rank) => ({
					get id() {
						visits++;
						return column;
					},
					column,
					rank,
					hasHeading: true,
					hasSort: rank !== undefined,
				}));
			});
			const loading = caseListFilterLoading(
				{ ...plan, workerSortFields },
				config,
				"optimized-field",
			);
			expect(loading?.cached).toEqual(
				new Set(
					plan.carriers.filter((_, i) => i % 2 === 0).map((c) => c.column),
				),
			);
			expect(visits).toBeLessThanOrEqual(2 * workerSortFields.length);
		},
	);

	it.each([8, 48])(
		"identifies failed waits among %i keys without rescanning failures per field",
		(size) => {
			const calculatedSorts = Array.from(
				{ length: size },
				(_, priority): CalculatedSort => ({
					uuid: testUuid(`wait-${priority}`),
					priority,
					direction: "asc",
					expression: {
						kind: "call",
						fn: "sleep",
						args: [
							term(literal(priority % 2 ? -1 : 0)),
							term(literal(priority)),
						],
					},
				}),
			);
			const config = resolveCaseListConfig({
				columns: [
					{
						...calculatedColumn(testUuid("code"), "Code", term(literal("A"))),
						loadBehavior: "defer",
					},
				],
				searchInputs: [],
				optimizations: true,
				calculatedSorts,
			});
			const plan = caseListOrderPlan(config, [], options);
			const failures = calculatedSorts
				.filter((_, i) => i % 2)
				.map((c) => c.uuid);
			let visits = 0;
			const invalidWaits = new Proxy(failures, {
				get(target, key, receiver) {
					if (typeof key === "string" && /^\d+$/.test(key)) visits++;
					return Reflect.get(target, key, receiver);
				},
			});
			const fields = caseListFilterFields(
				{
					...row,
					invalidWaits,
					calculated: Object.fromEntries(
						calculatedSorts.map(({ uuid }, i) => [
							uuid,
							i % 2 ? null : String(i),
						]),
					),
				},
				caseListFilterContext(config.columns, {
					caseProperties: [],
					calculatedTemporalTypes: new Map(),
					today: new Date("2026-05-06T12:00:00Z"),
					projectProse: () => "",
				}),
				plan,
				() => undefined,
				caseListFilterLoading(plan, config, "deferred"),
			);
			expect(fields.slice(1)).toEqual(
				calculatedSorts.map((_, i) =>
					i % 2
						? { refusal: "negative-sort-wait" }
						: { text: String(i), sortText: String(i) },
				),
			);
			expect(visits).toBeLessThanOrEqual(2 * failures.length);
		},
	);
});

describe("an uploaded image's path", () => {
	it("uses the archive path when a retained filename collides after case folding", () => {
		const assets = [
			testMediaAssetId("uppercase"),
			testMediaAssetId("lowercase"),
		];
		const paths = ["jr://file/images/Sign.png", "jr://file/images/sign.png"];
		const built = buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Intake",
							type: "survey",
							fields: assets.map((asset, i) =>
								f({
									kind: "text",
									id: i === 0 ? "first" : "second",
									label: proseText("Description"),
									label_media: { image: asset },
								}),
							),
						},
					],
				},
			],
		});
		const doc = editDoc(built, (doc) => {
			doc.appSettings.retainedMediaPlacements = Object.values(doc.fields).map(
				(field, index) => ({
					asset: assets[index],
					sourcePath: paths[index],
					site: {
						kind: "question",
						owner: field.uuid,
						role: "image",
						slot: "label",
						language: "en",
					},
				}),
			);
		});
		const one = {
			kind: "image",
			status: "ready",
			contentHash: "a".repeat(64),
			extension: ".png",
			sizeBytes: 112,
		} as const;
		const partial = installedImageReferences(doc, assets, { [assets[1]]: one });
		expect(partial(assets[1], paths[1])).toBeUndefined();
		const complete = installedImageReferences(doc, assets, {
			[assets[0]]: one,
			[assets[1]]: { ...one, contentHash: "b".repeat(64) },
		});
		expect(complete(assets[0], paths[0])).toBe(paths[0]);
		expect(complete(assets[1], paths[1])).toMatch(
			/^jr:\/\/file\/commcare\/b{64}-[-a-f0-9]+\.png$/,
		);
	});

	it("names the file by its content hash and extension under jr://file/commcare/", () => {
		expect(
			mediaImageReference({ contentHash: "ab12", extension: ".png" }),
		).toBe("jr://file/commcare/ab12.png");
	});
});

describe("order terms that tie", () => {
	const ties = (
		comparator: "text" | "integer" | "decimal",
		a: string,
		b: string,
	) =>
		orderTermsTie([{ text: a, comparator }], [{ text: b, comparator }], "utc");

	it("compares text with case ignored", () => {
		expect(ties("text", "Kano", "kano")).toBe(true);
		expect(ties("text", "Kano", "Kanoo")).toBe(false);
	});

	it("ties a blank only with a blank", () => {
		expect(ties("text", "", "")).toBe(true);
		expect(ties("integer", "", "0")).toBe(false);
		expect(ties("integer", "", "abc")).toBe(false);
	});

	it("compares whole numbers by their truncated value and their sign", () => {
		expect(ties("integer", "5", "05")).toBe(true);
		expect(ties("integer", "5.7", "5")).toBe(true);
		expect(ties("integer", "-0.5", "0")).toBe(false);
		expect(ties("integer", "-0", "0")).toBe(false);
		expect(ties("integer", "-.2", "-0")).toBe(true);
		expect(ties("integer", " 7 ", "7")).toBe(true);
	});

	it("ties every text that is no number under a numeric comparator", () => {
		expect(ties("integer", "abc", "xyz")).toBe(true);
		expect(ties("decimal", "1e3", "abc")).toBe(true);
		expect(ties("decimal", "1e3", "1000")).toBe(false);
	});

	it("compares the doubles Core reads, including both signs of zero", () => {
		expect(ties("decimal", "1.50", "1.5")).toBe(true);
		expect(ties("decimal", "\t1.\n", "1")).toBe(true);
		expect(ties("decimal", ".2", ".8")).toBe(false);
		expect(ties("decimal", "-0.0", "0")).toBe(false);
		expect(ties("decimal", "0.1", "0.10000000000000000001")).toBe(true);
		expect(ties("text", "0.1", "0.10000000000000000001")).toBe(false);
	});

	it("reads day numbers for dates only under numeric comparisons", () => {
		expect(ties("decimal", "2026-1-2", "2026-01-02")).toBe(true);
		expect(ties("integer", "2026-1-2", "2026-1-3")).toBe(false);
		expect(ties("text", "2026-1-2", "2026-01-02")).toBe(false);
	});

	it("keeps dates outside the store's timestamp range with other non-numbers", () => {
		expect(ties("decimal", "0000-02-29", "none")).toBe(true);
		expect(ties("integer", "\t0-1-2", "none")).toBe(true);
		expect(ties("decimal", "294277-1-1", "none")).toBe(true);
		expect(ties("decimal", "0001-01-02", "none")).toBe(false);
		expect(ties("text", "0000-02-29", "none")).toBe(false);
	});

	it("needs every term to tie", () => {
		expect(
			orderTermsTie(
				[
					{ text: "Kano", comparator: "text" },
					{ text: "1", comparator: "integer" },
				],
				[
					{ text: "kano", comparator: "text" },
					{ text: "2", comparator: "integer" },
				],
				"utc",
			),
		).toBe(false);
	});
});
