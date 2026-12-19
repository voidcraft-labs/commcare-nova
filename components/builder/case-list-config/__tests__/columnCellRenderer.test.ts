// Pure display/SSR projection. Native focus and popover interaction live in
// e2e/tests/case-workspace-audit.spec.ts; wire dates have their native Core suite.

import { DomUtils, parseDocument } from "htmlparser2";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expressionEditorFixture } from "@/__tests__/helpers/expressionEditorFixture";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import { rowsMatchingFilterText } from "@/components/preview/shared/listFilter";
import { caseListConfig } from "@/lib/__tests__/docHelpers";
import {
	type CaseListOrderPlan,
	type Column,
	calculatedColumn,
	dateColumn,
	dateCountColumn,
	idMappingColumn,
	idMappingEntry,
	imageMapColumn,
	imageMapEntry,
	intervalColumn,
	linkColumn,
	overdueMarkerColumn,
	phoneColumn,
	plainColumn,
} from "@/lib/domain";
import {
	ancestorPath,
	datetimeLiteral,
	eq,
	ifExpr,
	prop,
	relationStep,
	term,
} from "@/lib/domain/expression";
import { projectProseTemplate, proseText } from "@/lib/domain/prose";
import type { ReferenceNamesDoc } from "@/lib/domain/referenceNames";
import {
	type ColumnDisplayContext,
	formatDateForPreview,
	formatIntervalForPreview,
	projectColumnDisplay,
	resolveCalculatedTemporalType,
} from "@/lib/preview/columnDisplay";
import type {
	CaseRowWithCalculated,
	JsonObject,
} from "@/lib/preview/engine/caseDataBindingTypes";
import type { ImageReference } from "@/lib/preview/engine/caseListFilterFields";
import { previewPlatformRules } from "@/lib/preview/platform";
import { renderCalculatedCell, renderColumnCell } from "../columnCellRenderer";
import { admittedWorkspace } from "./admittedWorkspace";

const originalTimeZone = process.env.TZ;
const COLUMN_UUID = testUuid("00000000-0000-4000-8000-000000000001");
const TODAY = new Date("2026-07-17T12:00:00.000Z");
const EMPTY_DOC: ReferenceNamesDoc = { fields: {}, forms: {}, fieldOrder: {} };
const EMPTY_CONTEXT: ColumnDisplayContext = {
	calculatedTemporalTypes: new Map(),
	caseProperties: [],
	today: TODAY,
	// These fixtures label their options with literal prose, so an empty
	// document resolves everything they reference (nothing).
	projectProse: (template) => projectProseTemplate(template, EMPTY_DOC).text,
};

describe("case-list Preview cell formatting", () => {
	beforeAll(() => {
		process.env.TZ = "America/Los_Angeles";
	});

	afterAll(() => {
		if (originalTimeZone === undefined) {
			delete process.env.TZ;
		} else {
			process.env.TZ = originalTimeZone;
		}
	});

	it("keeps Android missing-image placeholders distinct from an unmapped answer", () => {
		const column = imageMapColumn(COLUMN_UUID, "care_status", "Status", [
			imageMapEntry("active", testMediaAssetId("active")),
		]);
		const remote = { address: "http://image.example.invalid/missing.png" };
		const context: ColumnDisplayContext = {
			...EMPTY_CONTEXT,
			caseImagePresentation: "row",
			imageFile: () => ({ reference: remote, androidMissingFile: true }),
		};
		expect(
			projectColumnDisplay(column, makeRow({ care_status: "active" }), context),
		).toMatchObject({
			kind: "missing-image",
		});
		expect(
			projectColumnDisplay(column, makeRow({ care_status: "other" }), context),
		).toEqual({
			kind: "value",
			text: "",
		});
		expect(
			renderToStaticMarkup(
				renderColumnCell(column, makeRow({ care_status: "active" }), context),
			),
		).toContain("<svg");
		expect(
			renderToStaticMarkup(
				renderColumnCell(column, makeRow({ care_status: "active" }), {
					...context,
					caseImagePresentation: "detail",
				}),
			),
		).toBe("");
	});

	it("loads Android network case images in tiles and reports the stop in ordinary views", () => {
		const column = imageMapColumn(COLUMN_UUID, "care_status", "Status", [
			imageMapEntry("active", testMediaAssetId("network")),
		]);
		const row = makeRow({ care_status: "active" });
		const remote = { address: "https://image.example.invalid/status.png" };
		const context: ColumnDisplayContext = {
			...EMPTY_CONTEXT,
			imageFile: () => ({
				reference: remote,
				visible: remote,
				androidNetworkAddress: true,
			}),
		};
		for (const presentation of ["row", "detail"] as const) {
			expect(
				projectColumnDisplay(column, row, {
					...context,
					caseImagePresentation: presentation,
				}),
			).toMatchObject({ kind: "unavailable-image", reason: "network" });
		}
		expect(
			projectColumnDisplay(column, row, {
				...context,
				caseImagePresentation: "tile",
			}),
		).toMatchObject({ kind: "image", address: remote.address });
	});

	describe("date columns", () => {
		it("renders every preset's exact stored CommCare pattern", () => {
			expect(formatDateForPreview("2026-07-14", "%m/%d/%Y")).toEqual({
				kind: "value",
				text: "07/14/2026",
			});
			expect(formatDateForPreview("2026-07-14", "%B %e, %Y")).toEqual({
				kind: "value",
				text: "July 14, 2026",
			});
			expect(formatDateForPreview("2026-07-14", "%Y-%m-%d")).toEqual({
				kind: "value",
				text: "2026-07-14",
			});
		});

		it("treats preset-like literal text as exact column bytes", () => {
			expect(formatDateForPreview("2026-07-14", "short")).toEqual({
				kind: "value",
				text: "short",
			});
		});

		it("honors custom JavaRosa tokens instead of substituting a locale date", () => {
			expect(formatDateForPreview("2026-07-14", "%A, %b %e (%w), %Y")).toEqual({
				kind: "value",
				text: "Tuesday, Jul 14 (2), 2026",
			});
		});

		it("keeps date-only and explicitly zoned values on JavaRosa's date axis", () => {
			expect(formatDateForPreview("2026-07-14", "%Y-%m-%d")).toEqual({
				kind: "value",
				text: "2026-07-14",
			});
			expect(
				formatDateForPreview("2026-07-14T01:30:00.000Z", "%Y-%m-%d %H:%M"),
			).toEqual({ kind: "value", text: "2026-07-14 18:30" });
		});

		it("uses an explained raw-value fallback for invalid case data", () => {
			expect(formatDateForPreview("2026-02-31", "%Y-%m-%d")).toEqual({
				kind: "fallback",
				text: "2026-02-31",
				message: "Showing the original value because it isn't a valid date",
			});
		});
	});

	describe("link columns", () => {
		const linkCell = (address: string) =>
			renderToStaticMarkup(
				renderColumnCell(
					linkColumn(COLUMN_UUID, "photo_url", "Photo", "View photo"),
					makeRow({ photo_url: address }),
					EMPTY_CONTEXT,
				),
			);

		it("opens a web address under the authored wording", () => {
			const html = linkCell("https://www.commcarehq.org/a/demo/x");

			expect(html).toContain('href="https://www.commcarehq.org/a/demo/x"');
			expect(html).toContain("View photo");
			// The cell's visible text is the label, so Quick Filter matches
			// the word a person can actually see.
			expect(html).not.toContain("commcarehq.org<");
		});

		it("reads link targets from the case data the device holds", () => {
			const context = { ...EMPTY_CONTEXT, reading: "casedb" } as const;
			const actual = {
				...makeRow({ "case-id": "https://example.test/stored" }),
				case_id: "https://example.test/actual",
			};
			const opaque = linkColumn(COLUMN_UUID, "case-id", "Case", "Open case");
			const owner = linkColumn(COLUMN_UUID, "userid", "Owner", "Open owner");

			const link = renderToStaticMarkup(
				renderColumnCell(opaque, actual, context),
			);
			expect(link).toContain('href="https://example.test/actual"');
			expect(
				renderToStaticMarkup(renderColumnCell(owner, actual, context)),
			).toBe("owner-test");
		});

		it("uses the saved choice text for a case-property link", () => {
			const column = linkColumn(COLUMN_UUID, "asset", "Asset", "View asset");
			const row = makeRow({ asset: ["https://example.test/asset"] });
			const context = { ...EMPTY_CONTEXT, reading: "casedb" } as const;
			const html = renderToStaticMarkup(renderColumnCell(column, row, context));
			expect(html).toContain('href="https://example.test/asset"');
			expect(html).toContain(">View asset</a>");
			expect(
				projectColumnDisplay(column, row, {
					...context,
					linkColumnInList: "raw-text",
				}),
			).toMatchObject({ text: "[View asset](https://example.test/asset)" });
		});

		it("refuses to make a script URL clickable, and still shows it", () => {
			// The value is whatever a worker submitted, so a case property
			// can hold anything. `target="_blank"` and `rel="noopener"`
			// govern the new context, not what a `javascript:` href runs, so
			// the scheme is the thing that has to be checked.
			for (const hostile of [
				"javascript:alert(1)",
				"JavaScript:alert(1)",
				"data:text/html,<script>alert(1)</script>",
				"vbscript:msgbox(1)",
			]) {
				const html = linkCell(hostile);
				expect(html).not.toContain("href=");
				// Hiding it would hide real case data; showing it as escaped
				// text is the honest render.
				expect(html).toContain(
					hostile.replace(/</g, "&lt;").replace(/>/g, "&gt;"),
				);
			}
		});

		it("shows a value that is not a URL at all as plain text", () => {
			const html = linkCell("not an address");

			expect(html).not.toContain("href=");
			expect(html).toContain("not an address");
		});

		it("renders an empty cell when the property holds nothing", () => {
			expect(linkCell("")).not.toContain("href=");
		});

		it("shows the column's markdown as written in an Android list, and the filter matches it", () => {
			const column = linkColumn(
				COLUMN_UUID,
				"photo_url",
				"Photo",
				"View photo",
			);
			const android: ColumnDisplayContext = {
				...EMPTY_CONTEXT,
				linkColumnInList: "raw-text",
			};
			const row = makeRow({ photo_url: "https://example.org/x" });
			const html = renderToStaticMarkup(renderColumnCell(column, row, android));
			expect(html).not.toContain("href=");
			expect(visibleText(html)).toBe("[View photo](https://example.org/x)");
			expect(filterKeepsRow([column], row, "example.org", android)).toBe(true);
			/* Blank in, blank out, as the column's display expression gives. */
			expect(
				projectColumnDisplay(column, makeRow({ photo_url: "" }), android),
			).toEqual({ kind: "value", text: "" });
		});
	});

	it.each([
		["not an address", true],
		["javascript:alert(1)", true],
		["   ", false],
	] as const)(
		"shows a link fallback as written and filters it by the markdown a device holds for %j",
		(address, hasLinkLabel) => {
			const column = linkColumn(
				COLUMN_UUID,
				"photo_url",
				"Photo",
				"View photo",
			);
			const config = caseListConfig([{ field: "case_name", header: "Name" }]);
			config.columns = [column];
			config.listColumnOrder = [column.uuid];
			config.detailColumnOrder = [column.uuid];
			admittedWorkspace(
				[
					{
						name: "patient",
						properties: [
							{
								name: "photo_url",
								label: proseText("Photo"),
								data_type: "text",
							},
						],
					},
				],
				config,
			);
			const row = makeRow({ photo_url: address });
			expect(projectColumnDisplay(column, row, EMPTY_CONTEXT)).toEqual({
				kind: "value",
				text: address.trim(),
			});
			/* The device's field is the column's display expression,
			 * `[View photo](<value>)` for a nonempty restored leaf. */
			expect(filterKeepsRow([column], row, "View photo", EMPTY_CONTEXT)).toBe(
				hasLinkLabel,
			);
			if (address.trim())
				expect(
					filterKeepsRow([column], row, address.trim(), EMPTY_CONTEXT),
				).toBe(true);
		},
	);

	describe("phone columns", () => {
		it("renders the promised tappable tel action and keeps the visible number", () => {
			const html = renderToStaticMarkup(
				renderColumnCell(
					phoneColumn(COLUMN_UUID, "phone", "Phone"),
					makeRow({ phone: "+1 202 555 0123" }),
					EMPTY_CONTEXT,
				),
			);
			expect(html).toContain('href="tel:+1 202 555 0123"');
			expect(html).toContain('aria-label="Call +1 202 555 0123"');
			expect(html).toContain("+1 202 555 0123");
		});
	});

	describe("interval columns", () => {
		it("uses the exact 30.4375-day month divisor and threshold replacement", () => {
			const withinThreshold = intervalColumn(
				COLUMN_UUID,
				"date_opened",
				"Months open",
				3,
				"months",
				"always",
				"Overdue",
			);
			expect(
				formatIntervalForPreview("2026-04-17", withinThreshold, TODAY),
			).toEqual({ kind: "value", text: "2" });

			const overdue = { ...withinThreshold, threshold: 2 };
			expect(formatIntervalForPreview("2026-04-17", overdue, TODAY)).toEqual({
				kind: "value",
				text: "Overdue",
			});
		});

		it("matches the emitted blank, boundary, and future-date branches", () => {
			const flag = intervalColumn(
				COLUMN_UUID,
				"last_visit",
				"Follow-up",
				7,
				"days",
				"flag",
				"Due",
			);
			expect(formatIntervalForPreview("", flag, TODAY)).toEqual({
				kind: "value",
				text: "Due",
			});
			expect(formatIntervalForPreview("2026-07-10", flag, TODAY)).toEqual({
				kind: "value",
				text: "",
			});

			const always = { ...flag, display: "always" as const };
			expect(formatIntervalForPreview("", always, TODAY)).toEqual({
				kind: "value",
				text: "",
			});
			expect(formatIntervalForPreview("2026-07-24", always, TODAY)).toEqual({
				kind: "value",
				text: "-7",
			});
		});

		it("uses the worker's local calendar day after UTC has crossed midnight", () => {
			const column = intervalColumn(
				COLUMN_UUID,
				"last_visit",
				"Days since visit",
				7,
				"days",
				"always",
				"Overdue",
			);
			// 02:00 UTC is still July 17 in the test's America/Los_Angeles zone.
			const localEvening = new Date("2026-07-18T02:00:00.000Z");
			expect(
				formatIntervalForPreview("2026-07-17", column, localEvening),
			).toEqual({ kind: "value", text: "0" });
		});

		it("retains JavaRosa's authored date when an explicit zone crosses midnight", () => {
			const column = intervalColumn(
				COLUMN_UUID,
				"last_visit",
				"Days since visit",
				7,
				"days",
				"always",
				"Overdue",
			);
			// 03:00 UTC on July 19 is 20:00 on July 18 in America/Los_Angeles.
			// DateUtils.parseDateTime converts the clock into the device zone but
			// deliberately copies it back onto the authored Y-M-D. Device
			// `date(@last_visit)` therefore remains July 19 while local today is
			// July 18, producing -1.
			const localEvening = new Date("2026-07-19T04:00:00.000Z");
			expect(
				formatIntervalForPreview(
					"2026-07-19T03:00:00.000Z",
					column,
					localEvening,
				),
			).toEqual({ kind: "value", text: "-1" });
		});

		it("does not invent an interval for invalid stored data", () => {
			const column = intervalColumn(
				COLUMN_UUID,
				"last_visit",
				"Follow-up",
				1,
				"weeks",
				"always",
				"Due",
			);
			expect(formatIntervalForPreview("not-a-date", column, TODAY)).toEqual({
				kind: "fallback",
				text: "not-a-date",
				message:
					"Preview can't calculate this interval because the value isn't a valid date",
			});
		});
	});

	it.each([
		["", "Unspecified"],
		["east bank", "East Bank"],
		["the east bank", "East Bank"],
		["the  east bank", "Unspecified East Bank"],
		["east banker", ""],
		["east\tbank", ""],
	])(
		"matches complete mapping keys against the saved value %j",
		(saved, text) => {
			const column = idMappingColumn(COLUMN_UUID, "village", "Village", [
				idMappingEntry("", "Unspecified"),
				idMappingEntry(" east bank ", "East Bank"),
			]);
			expect(
				projectColumnDisplay(
					column,
					makeRow({ village: saved }),
					EMPTY_CONTEXT,
				),
			).toEqual({ kind: "value", text });
		},
	);

	it.each([
		["2026-02-15", "months-until", "1"],
		["2026-02-14", "months-until", "0"],
		["2026-02-14", "weeks-since", "-4"],
		["2025-01-15", "years-since", "0"],
		["2025-01-14", "years-since", "1"],
		["", "days-since", ""],
	] as const)("shows %s measured in %s", (date, period, text) => {
		const column = dateCountColumn(COLUMN_UUID, "visit_date", "Visit", period);
		expect(
			projectColumnDisplay(column, makeRow({ visit_date: date }), {
				...EMPTY_CONTEXT,
				today: new Date(2026, 0, 15),
			}),
		).toEqual({ kind: "value", text });
	});
	it.each([
		["", 3, "*"],
		["2026-01-15", 0, ""],
		["2026-01-14", 1, ""],
		["2026-01-13", 1, "*"],
		["2026-01-16", -2, "*"],
		["2026-01-17", -2, ""],
	] as const)(
		"flags date %s when its threshold %s is crossed",
		(date, days, text) => {
			const column = overdueMarkerColumn(
				COLUMN_UUID,
				"visit_date",
				"Due",
				days,
			);
			expect(
				projectColumnDisplay(column, makeRow({ visit_date: date }), {
					...EMPTY_CONTEXT,
					today: new Date(2026, 0, 15),
				}),
			).toEqual({ kind: "value", text });
		},
	);
	it.each([
		[false, "2026-09-30"],
		[true, "2026-09-29"],
	] as const)(
		"renders built-in case dates in Results, Details and Quick Filter when an unsynced transaction is present = %s",
		(local, day) => {
			const instant = new Date("2026-09-30T06:57:00.123Z");
			const row = {
				...makeRow({ attempt_at: "2026-09-29T23:57:00.123-07:00" }),
				opened_on: instant,
				modified_on: instant,
				...(local &&
					({
						deviceLocalOpenedOn: true,
						deviceLocalModifiedOn: true,
					} as const)),
			};
			for (const property of ["date_opened", "last_modified"]) {
				const plain = plainColumn(COLUMN_UUID, property, "When");
				expect(filterKeepsRow([plain], row, day, EMPTY_CONTEXT)).toBe(true);
				expect(filterKeepsRow([plain], row, "23:57", EMPTY_CONTEXT)).toBe(
					false,
				);
				expect(projectColumnDisplay(plain, row, EMPTY_CONTEXT)).toEqual({
					kind: "value",
					text: day,
				});
				const date = dateColumn(
					COLUMN_UUID,
					property,
					"When",
					"%Y-%m-%d %H:%M",
				);
				expect(projectColumnDisplay(date, row, EMPTY_CONTEXT)).toEqual({
					kind: "value",
					text: `${day} 00:00`,
				});
				const mapping = idMappingColumn(COLUMN_UUID, property, "When", [
					idMappingEntry(day, "Recorded day"),
				]);
				expect(projectColumnDisplay(mapping, row, EMPTY_CONTEXT)).toEqual({
					kind: "value",
					text: "Recorded day",
				});
			}
			expect(
				projectColumnDisplay(
					plainColumn(COLUMN_UUID, "attempt_at", "Event time"),
					row,
					EMPTY_CONTEXT,
				),
			).toEqual({ kind: "value", text: "2026-09-29T23:57:00.123-07:00" });
			expect(
				projectColumnDisplay(
					dateColumn(COLUMN_UUID, "attempt_at", "Event time", "%Y-%m-%d %H:%M"),
					row,
					EMPTY_CONTEXT,
				),
			).toEqual({ kind: "value", text: "2026-09-29 23:57" });
			expect(row.opened_on).toEqual(instant);
		},
	);

	it("keeps the modification clock only in XML Results and their Quick Filter", () => {
		const instant = new Date("2026-09-30T06:57:00.123Z");
		const row = {
			...makeRow({ userid: "local" }),
			opened_on: instant,
			modified_on: instant,
			deviceLocalModifiedOn: true as const,
			owner_id: "remote",
		};
		const results: ColumnDisplayContext = {
			...EMPTY_CONTEXT,
			reading: "results",
			searchResultStorage: "xml",
		};
		const opened = plainColumn(COLUMN_UUID, "date_opened", "Opened");
		expect(projectColumnDisplay(opened, row, results)).toEqual({
			kind: "value",
			text: "2026-09-30",
		});
		expect(filterKeepsRow([opened], row, "2026-09-30", results)).toBe(true);
		expect(
			projectColumnDisplay(
				dateColumn(COLUMN_UUID, "date_opened", "Opened", "%Y-%m-%d %H:%M"),
				row,
				results,
			),
		).toEqual({ kind: "value", text: "2026-09-30 00:00" });
		const modified = plainColumn(COLUMN_UUID, "last_modified", "Modified");
		expect(projectColumnDisplay(modified, row, results)).toEqual({
			kind: "value",
			text: "2026-09-30T06:57:00.123000Z",
		});
		expect(filterKeepsRow([modified], row, "06:57", results)).toBe(true);
		const indexed: ColumnDisplayContext = {
			...results,
			searchResultStorage: "indexed",
		};
		expect(projectColumnDisplay(modified, row, indexed)).toEqual({
			kind: "value",
			text: "2026-09-30",
		});
		expect(filterKeepsRow([modified], row, "06:57", indexed)).toBe(false);
		expect(filterKeepsRow([modified], row, "2026-09-30", indexed)).toBe(true);
		// Rounding the modification date must leave the Results owner intact.
		const owner = plainColumn(COLUMN_UUID, "owner_id", "Owner");
		expect(projectColumnDisplay(owner, row, indexed).text).toBe("remote");
		// Only the device's own record can use the local submission day.
		expect(projectColumnDisplay(modified, row, EMPTY_CONTEXT).text).toBe(
			"2026-09-29",
		);
	});

	it("infers calendar display for calculated metadata on this record and a parent, keeping custom datetimes distinct", () => {
		const properties = ["date_opened", "last_modified", "attempt_at"].map(
			(name) => ({
				name,
				label: proseText(name),
				data_type: "datetime" as const,
			}),
		);
		const context = expressionEditorFixture("calculated-column", {
			caseTypes: [
				{ name: "visit", parent_type: "household", properties },
				{ name: "household", properties },
			],
			currentCaseType: "visit",
			knownInputs: [],
		}).context.expressionContext;
		const opened = term(prop("visit", "date_opened"));
		const modified = term(prop("visit", "last_modified"));
		const custom = term(prop("visit", "attempt_at"));
		const condition = eq(opened, term(datetimeLiteral("2026-09-29T07:00:00Z")));
		expect(
			resolveCalculatedTemporalType(
				calculatedColumn(
					COLUMN_UUID,
					"When",
					ifExpr(condition, opened, modified),
				),
				context,
				"casedb",
			),
		).toBe("date");
		expect(
			resolveCalculatedTemporalType(
				calculatedColumn(
					COLUMN_UUID,
					"When",
					ifExpr(condition, opened, custom),
				),
				context,
				"casedb",
			),
		).toBe("datetime");

		for (const path of [
			undefined,
			ancestorPath(relationStep("parent", "household")),
		]) {
			for (const property of ["date_opened", "last_modified", "attempt_at"]) {
				const column = calculatedColumn(
					COLUMN_UUID,
					"When",
					term(prop("visit", property, path)),
				);
				// A casedb row holds both system dates as the worker's day.
				expect(resolveCalculatedTemporalType(column, context, "casedb")).toBe(
					property === "attempt_at" ? "datetime" : "date",
				);
				// Only an XML result holds the modification timestamp.
				expect(resolveCalculatedTemporalType(column, context, "results")).toBe(
					property === "date_opened" ? "date" : "datetime",
				);
				expect(
					resolveCalculatedTemporalType(
						column,
						context,
						"results",
						false,
						"indexed",
					),
				).toBe(property === "attempt_at" ? "datetime" : "date");
			}
		}
	});

	it("renders calculated booleans as worker-facing answers and preserves zero", () => {
		expect(visibleText(renderToStaticMarkup(renderCalculatedCell(true)))).toBe(
			"Yes",
		);
		expect(visibleText(renderToStaticMarkup(renderCalculatedCell(false)))).toBe(
			"No",
		);
		expect(renderToStaticMarkup(renderCalculatedCell(0))).toContain("0");
	});

	it("localizes calculated dates and datetimes without exposing wire text", () => {
		const date = new Date("2026-05-06T00:00:00.000Z");
		const dateHtml = renderToStaticMarkup(renderCalculatedCell(date, "date"));
		expect(visibleText(dateHtml)).toBe(
			date.toLocaleDateString(undefined, {
				day: "numeric",
				month: "long",
				timeZone: "UTC",
				year: "numeric",
			}),
		);
		expect(visibleText(dateHtml)).not.toContain("2026-05-06T");

		// Midnight is a valid datetime too. The authored expression type, not a
		// timestamp heuristic, decides whether its clock is shown.
		const datetime = new Date("2026-05-06T00:00:00.000Z");
		const datetimeHtml = renderToStaticMarkup(
			renderCalculatedCell(datetime, "datetime"),
		);
		expect(visibleText(datetimeHtml)).toBe(
			datetime.toLocaleString(undefined, {
				day: "numeric",
				hour: "numeric",
				minute: "2-digit",
				month: "long",
				year: "numeric",
			}),
		);
		expect(visibleText(datetimeHtml)).not.toContain("2026-05-06T00:00:00.000Z");
		expect(datetimeHtml).toContain('dateTime="2026-05-06T00:00:00.000Z"');
	});

	it("resolves a calculated temporal type from the authored expression", () => {
		const context = expressionEditorFixture("calculated-column", {
			caseTypes: [
				{
					name: "patient",
					properties: [
						{
							name: "date_opened",
							label: proseText("Date opened"),
							data_type: "date" as const,
						},
					],
				},
			],
			knownInputs: [],
			currentCaseType: "patient",
		}).context.expressionContext;
		expect(
			resolveCalculatedTemporalType(
				calculatedColumn(COLUMN_UUID, "Today", { kind: "today" }),
				context,
				"casedb",
			),
		).toBe("date");
		expect(
			resolveCalculatedTemporalType(
				calculatedColumn(COLUMN_UUID, "Now", { kind: "now" }),
				context,
				"casedb",
			),
		).toBe("datetime");
		expect(
			resolveCalculatedTemporalType(
				calculatedColumn(
					COLUMN_UUID,
					"Opened",
					term(prop("patient", "date_opened")),
				),
				context,
				"casedb",
			),
		).toBe("date");
	});

	it("renders multi-select values as option labels rather than storage JSON", () => {
		const column = plainColumn(COLUMN_UUID, "tags", "Tags");
		const row = makeRow({ tags: ["follow_up", "imported", "vip"] });
		const context: ColumnDisplayContext = {
			...EMPTY_CONTEXT,
			caseProperties: [
				{
					name: "tags",
					label: proseText("Tags"),
					data_type: "multi_select" as const,
					options: [
						{ value: "vip", label: proseText("VIP") },
						{ value: "follow_up", label: proseText("Needs follow-up") },
					],
				},
			],
		};

		expect(projectColumnDisplay(column, row, context)).toEqual({
			kind: "value",
			text: "VIP Needs follow-up imported",
		});
		expect(
			projectColumnDisplay(
				{ ...column, showChoice: "saved-value" },
				row,
				context,
			),
		).toEqual({
			kind: "value",
			text: "follow_up imported vip",
		});
		const html = renderToStaticMarkup(renderColumnCell(column, row, context));
		expect(html).toContain("VIP Needs follow-up imported");
		expect(html).not.toContain("[&quot;vip&quot;");
	});

	it("keeps Quick Filter aligned with every semantic cell format", () => {
		const status = idMappingColumn(
			testUuid("00000000-0000-4000-8000-000000000002"),
			"status_code",
			"Status",
			[idMappingEntry("active", "Active"), idMappingEntry("urgent", "Urgent")],
		);
		const visit = dateColumn(
			testUuid("00000000-0000-4000-8000-000000000003"),
			"visit_date",
			"Visit date",
			"%B %e, %Y",
		);
		const followUp = intervalColumn(
			testUuid("00000000-0000-4000-8000-000000000004"),
			"visit_date",
			"Follow-up",
			1,
			"days",
			"flag",
			"Follow-up due",
		);
		const ready = calculatedColumn(
			testUuid("00000000-0000-4000-8000-000000000005"),
			"Ready",
			{ kind: "term", term: { kind: "literal", value: true } },
		);
		const row = makeRow(
			{
				status_code: ["urgent", "unknown", "active"],
				visit_date: "2026-07-14",
			},
			{ [ready.uuid]: true },
		);
		const columns = [status, visit, followUp, ready];
		const context: ColumnDisplayContext = EMPTY_CONTEXT;

		expect(filterKeepsRow(columns, row, "Active Urgent", context)).toBe(true);
		expect(filterKeepsRow(columns, row, "July 14", context)).toBe(true);
		expect(filterKeepsRow(columns, row, "follow-up due", context)).toBe(true);
		/* A calculated yes/no holds XPath's string of it on a device, though
		 * the cell reads Yes. */
		expect(filterKeepsRow(columns, row, "true", context)).toBe(true);
		expect(filterKeepsRow(columns, row, "Yes", context)).toBe(false);
		expect(filterKeepsRow([status], row, "unknown", context)).toBe(false);
		expect(filterKeepsRow(columns, row, '["active"', context)).toBe(false);
	});

	it("shows an independent matching rule even when the unused property has an unrecognized saved shape", () => {
		const uuid = testUuid("independent-mapping");
		const source = {
			uuid,
			when: { kind: "match-all" as const },
			label: "Ready",
		};
		const column = {
			...idMappingColumn(COLUMN_UUID, "badge", "Status", [
				source,
				idMappingEntry("ready", "Saved ready"),
			]),
			behavior: "first-match" as const,
		};
		const row = makeRow({ badge: { fromImport: true } }, { [uuid]: "1" });
		expect(projectColumnDisplay(column, row, EMPTY_CONTEXT)).toEqual({
			kind: "value",
			text: "Ready",
		});
		expect(
			projectColumnDisplay(
				{ ...column, mapping: column.mapping.toReversed() },
				row,
				EMPTY_CONTEXT,
			),
		).toMatchObject({ kind: "fallback" });
	});
	it("draws the first selected image mapping and filters by its image's path", () => {
		const primary = testMediaAssetId("asset-primary");
		const secondary = testMediaAssetId("asset-secondary");
		const column = imageMapColumn(COLUMN_UUID, "badge", "Badge", [
			imageMapEntry("primary", primary),
			imageMapEntry("secondary", secondary),
		]);
		const paths = new Map<Parameters<ImageReference>[0], string>([
			[primary, "jr://file/commcare/a1b2.png"],
			[secondary, "jr://file/commcare/c3d4.png"],
		]);
		const imageReference: ImageReference = (assetId) => paths.get(assetId);
		const row = makeRow({ badge: ["secondary", "primary"] });
		const context: ColumnDisplayContext = {
			...EMPTY_CONTEXT,
			caseProperties: [
				{
					name: "badge",
					label: proseText("Badge"),
					data_type: "single_select",
					options: [
						{ value: "primary", label: proseText("Primary alert") },
						{ value: "secondary", label: proseText("Secondary alert") },
					],
				},
			],
		};

		expect(projectColumnDisplay(column, row, context)).toMatchObject({
			kind: "image",
			text: "Primary alert",
		});
		const keeps = (text: string, reference = imageReference) =>
			filterKeepsRow([column], row, text, context, undefined, reference);
		/* A device's field is the path the first entry the value holds names,
		 * never the label the cell is read out by. */
		expect(keeps("a1b2")).toBe(true);
		expect(keeps("c3d4")).toBe(false);
		expect(keeps("primary")).toBe(false);
		/* A row the value holds no entry of holds a blank field. */
		expect(
			filterKeepsRow(
				[column],
				makeRow({ badge: "other" }),
				"commcare",
				context,
				undefined,
				imageReference,
			),
		).toBe(false);
		/* Until Preview has read the image's media row, the field holds nothing. */
		expect(keeps("commcare", () => undefined)).toBe(false);
	});

	it("keeps authoring blank-value labels English while worker cells follow their language", () => {
		const column = plainColumn(COLUMN_UUID, "notes", "Notes");
		const row = makeRow({});
		expect(
			renderToStaticMarkup(renderColumnCell(column, row, EMPTY_CONTEXT)),
		).toContain("No value");
		expect(
			renderToStaticMarkup(
				renderColumnCell(column, row, { ...EMPTY_CONTEXT, language: "spa" }),
			),
		).toContain("Sin valor");
	});

	it("preserves calculated missing, invalid-date, and structured fallbacks", () => {
		const missing = renderToStaticMarkup(renderCalculatedCell(null));
		expect(missing).toContain('aria-hidden="true"');
		expect(missing).toContain("–");
		expect(missing).toContain("No value");
		expect(
			renderToStaticMarkup(renderCalculatedCell(new Date(Number.NaN))),
		).toContain("Invalid date");
		const structured = renderToStaticMarkup(
			renderCalculatedCell({ status: "ready" }),
		);
		expect(structured).toContain("Unavailable");
		expect(structured).not.toContain("status");
	});
});

/** Read SSR text through an HTML parser; this is not an HTML sanitizer. */
function visibleText(html: string): string {
	return DomUtils.textContent(parseDocument(html));
}

function makeRow(
	properties: JsonObject,
	calculated: CaseRowWithCalculated["calculated"] = {},
): CaseRowWithCalculated {
	return {
		case_id: "11111111-1111-4111-8111-111111111111",
		case_type: "patient",
		case_name: "Example",
		app_id: "app-test",
		owner_id: "owner-test",
		status: "open",
		opened_on: null,
		modified_on: null,
		closed_on: null,
		external_id: null,
		parent_case_id: null,
		properties,
		calculated,
	};
}

/** Whether the list's filter, exact and as Web Apps runs it, keeps the row. */
function filterKeepsRow(
	columns: readonly Column[],
	row: CaseRowWithCalculated,
	filterText: string,
	context: ColumnDisplayContext,
	plan?: CaseListOrderPlan,
	imageReference: ImageReference = () => undefined,
): boolean {
	return (
		rowsMatchingFilterText(columns, [row], filterText, context, plan, {
			fuzzy: false,
			rules: previewPlatformRules("web-apps"),
			edited: true,
			imageReference,
		}).length === 1
	);
}
