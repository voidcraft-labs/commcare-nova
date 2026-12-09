// The case store reads a worker's dates in the zone their browser reports,
// exactly as Preview's form engine reads them (`lib/domain/deviceTimeZone.ts`):
// a slashless name, a fixed offset and an `Area/Location` name alike. Each
// instant below sits where the zone's offset changes the day, so a zone read
// with the wrong sign, as a fixed abbreviation, or as UTC gives another day.
import { sql } from "kysely";
import { describe } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { toWire } from "@/lib/commcare/xpath/wire/fromExpression";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { CaseType } from "@/lib/domain";
import {
	resolveDeviceTimeZone,
	unknownDeviceTimeZoneMessage,
} from "@/lib/domain/deviceTimeZone";
import type { Expression } from "@/lib/domain/expression";
import {
	datetimeCoerce,
	eq,
	formatDate,
	literal,
	prop,
	term,
} from "@/lib/domain/expression/builders";
import { slotContext } from "@/lib/domain/expression/context";
import { proseText } from "@/lib/domain/prose";
import { evaluateInDeviceZone } from "@/lib/preview/xpath/coreDays";
import { evaluate } from "@/lib/preview/xpath/evaluator";
import type { EvalContext } from "@/lib/preview/xpath/types";
import {
	compileExpression,
	type ExpressionCompileContext,
} from "../compileExpression";
import { compilePredicate } from "../compilePredicate";
import { sqlViewerTimeZone } from "../viewerTimeZone";
import { expect, makeCaseRow, test } from "./setup";

const APP_ID = "app-expression-compiler";
const PROJECT_ID = "owner-expression-compiler";
const SCHEMAS = new Map<string, CaseType>([
	[
		"patient",
		{
			name: "patient",
			properties: [
				{ name: "visited", label: proseText("Visited"), data_type: "datetime" },
			],
		},
	],
]);

function makeCtx(
	db: ExpressionCompileContext["db"],
	viewerTimeZone: string,
): ExpressionCompileContext {
	return {
		reading: "casedb",
		db,
		appId: APP_ID,
		projectId: PROJECT_ID,
		anchorAlias: "c",
		currentCaseType: "patient",
		caseTypeSchemas: SCHEMAS,
		bindings: { viewerTimeZone },
		compilePredicate: (predicate, context) =>
			compilePredicate(predicate, context),
	};
}

const EMPTY_PREVIEW_CONTEXT: EvalContext = {
	getValue: () => undefined,
	contextPath: "/data/current",
	position: 1,
};

/** What Preview's form engine gives the same `format-date` of `instant`, in
 * the zone the browser reports: the expression printed as a device reads it
 * (a Hidden Value's calculation), evaluated by Preview's XPath engine. */
function previewText(zone: string, instant: string, pattern: string): unknown {
	const device = resolveDeviceTimeZone(zone);
	if (device === undefined) throw new Error(`Preview cannot read ${zone}.`);
	const expression = formatDate(
		datetimeCoerce(term(literal(instant))),
		pattern,
	);
	const key = `${instant}|${pattern}`;
	const xpath = printedForDevice.get(key) ?? printForDevice(expression);
	printedForDevice.set(key, xpath);
	return evaluateInDeviceZone(device, () =>
		evaluate(xpath, EMPTY_PREVIEW_CONTEXT),
	);
}

const printedForDevice = new Map<string, string>();

/** `expression` printed as a device reads a Hidden Value's calculation. */
function printForDevice(expression: Expression): string {
	const uuid = testUuid("viewer-zone-shown");
	const doc = buildDoc({
		modules: [
			{
				name: "Records",
				forms: [
					{
						name: "Collect",
						type: "survey",
						fields: [
							f({ uuid, id: "shown", kind: "hidden", calculate: expression }),
						],
					},
				],
			},
		],
	});
	const types = slotContext(
		doc,
		{ entity: "field", uuid, slot: "calculate" },
		new Map(),
	);
	if (types === undefined)
		throw new Error("The Hidden Value fixture has no calculation slot.");
	return serializeWire(toWire(expression, { target: "xform", types }), {
		target: "xform",
		constraint: false,
	}).text;
}

const WINTER = "2026-03-01T02:30:00Z";
const SUMMER = "2026-07-15T22:30:00Z";

// The zones the browser reports in the worker-history replay matrix, with
// the wall clock each gives both instants. A POSIX offset read with ISO's
// sign, `CET` read as Postgres's fixed `CET` abbreviation (+01:00 all
// summer), or a downgrade to UTC each lands on another day or hour.
const MATRIX = [
	["EST5EDT", "2026-02-28 21", "2026-07-15 18"],
	["-03:00", "2026-02-28 23", "2026-07-15 19"],
	["Etc/GMT+12", "2026-02-28 14", "2026-07-15 10"],
	["CET", "2026-03-01 03", "2026-07-16 00"],
	["+05:30", "2026-03-01 08", "2026-07-16 04"],
	["Pacific/Kiritimati", "2026-03-01 16", "2026-07-16 12"],
	["GMT", "2026-03-01 02", "2026-07-15 22"],
	["UTC", "2026-03-01 02", "2026-07-15 22"],
] as const;

describe("the worker's time zone in SQL", () => {
	test.for(MATRIX)(
		"formats a date and time in %s as Preview does",
		async ([zone, winter, summer], { db }) => {
			for (const [instant, expected] of [
				[WINTER, winter],
				[SUMMER, summer],
			] as const) {
				const pattern = "%Y-%m-%d %H";
				const expr = compileExpression(
					formatDate(datetimeCoerce(term(literal(instant))), pattern),
					makeCtx(db, zone),
				);
				const row = await db
					.selectNoFrom(sql<string>`${expr}`.as("v"))
					.executeTakeFirstOrThrow();
				expect(row.v, `${zone} at ${instant}`).toBe(expected);
				expect(
					previewText(zone, instant, pattern),
					`${zone} at ${instant}`,
				).toBe(expected);
			}
		},
	);

	// A filter compiles `format-date` over a stored date and time to a large
	// expression, so each zone filters once: west of UTC on the winter
	// instant, whose day there is the day before, and otherwise on the
	// summer one, a day ahead east of UTC (and `CET`'s daylight hour). Read
	// as UTC, with the wrong sign, or as a fixed abbreviation, the filter
	// finds no case.
	test.for(MATRIX)(
		"filters a case list by its day in %s as Preview reads it",
		{ timeout: 30_000 },
		async ([zone, winter], { db }) => {
			const ids = {
				[WINTER]: "30000000-0000-0000-0000-0000000000c1",
				[SUMMER]: "30000000-0000-0000-0000-0000000000c2",
			};
			await db
				.insertInto("cases")
				.values(
					Object.entries(ids).map(([visited, caseId]) =>
						makeCaseRow({
							case_id: caseId,
							app_id: APP_ID,
							project_id: PROJECT_ID,
							case_type: "patient",
							properties: JSON.stringify({ visited }),
						}),
					),
				)
				.execute();
			const instant = winter.startsWith(WINTER.slice(0, 10)) ? SUMMER : WINTER;
			const day = previewText(zone, instant, "%Y-%m-%d");
			if (typeof day !== "string")
				throw new Error(`Preview gave no day for ${zone} at ${instant}.`);
			const rows = await db
				.selectFrom("cases as c")
				.select("c.case_id")
				.where("c.app_id", "=", APP_ID)
				.where(
					compilePredicate(
						eq(
							formatDate(
								datetimeCoerce(term(prop("patient", "visited"))),
								"%Y-%m-%d",
							),
							term(literal(day)),
						),
						makeCtx(db, zone),
					),
				)
				.execute();
			expect(
				rows.map((row) => row.case_id),
				`${zone}: ${day}`,
			).toEqual([ids[instant]]);
		},
	);

	test("refuses a zone Preview cannot read, with Preview's words", ({ db }) => {
		expect(() =>
			compileExpression(
				formatDate(datetimeCoerce(term(literal(WINTER))), "%H"),
				makeCtx(db, "Nowhere/Land"),
			),
		).toThrow(unknownDeviceTimeZoneMessage("Nowhere/Land"));
	});

	// Postgres reads a name in its abbreviation table before its zone names,
	// so a slashless id must reach it as the `Area/Location` zone `Intl` names.
	// Each offset Postgres gives agrees with `Intl`'s in winter and summer.
	test("reads every slashless zone id with its own daylight saving", async ({
		db,
	}) => {
		const slashless = [
			"CET",
			"MET",
			"EET",
			"WET",
			"EST",
			"MST",
			"HST",
			"EST5EDT",
			"CST6CDT",
			"MST7MDT",
			"PST8PDT",
			"GMT",
			"GMT0",
			"GMT+0",
			"GMT-0",
			"Greenwich",
			"UCT",
			"UTC",
			"Universal",
			"Zulu",
			"Cuba",
			"Egypt",
			"Eire",
			"GB",
			"GB-Eire",
			"Hongkong",
			"Iceland",
			"Iran",
			"Israel",
			"Jamaica",
			"Japan",
			"Kwajalein",
			"Libya",
			"NZ",
			"NZ-CHAT",
			"Navajo",
			"PRC",
			"Poland",
			"Portugal",
			"ROC",
			"ROK",
			"Singapore",
			"Turkey",
			"W-SU",
		];
		const zones = slashless.map((id) => {
			const zone = resolveDeviceTimeZone(id);
			expect(zone, id).toBeDefined();
			expect(zone === "UTC" || zone?.includes("/"), `${id} → ${zone}`).toBe(
				true,
			);
			return zone ?? "UTC";
		});
		for (const instant of [WINTER, SUMMER]) {
			const read = await postgresWallClocks(
				db,
				slashless.map((id) => sqlViewerTimeZone(id)),
				instant,
			);
			expect(
				Object.fromEntries(slashless.map((id, index) => [id, read[index]])),
				instant,
			).toEqual(
				Object.fromEntries(
					slashless.map((id, index) => [
						id,
						intlWallClock(zones[index] ?? "UTC", instant),
					]),
				),
			);
		}
	});

	test("reads every fixed offset with ISO 8601's sign", async ({ db }) => {
		const offsets = [
			"+14:00",
			"+05:45",
			"+00:00",
			"-00:30",
			"-09:30",
			"-12:00",
		];
		for (const id of offsets) expect(resolveDeviceTimeZone(id), id).toBe(id);
		const read = await postgresWallClocks(
			db,
			offsets.map((id) => sqlViewerTimeZone(id)),
			WINTER,
		);
		expect(
			Object.fromEntries(offsets.map((id, index) => [id, read[index]])),
		).toEqual(
			Object.fromEntries(offsets.map((id) => [id, intlWallClock(id, WINTER)])),
		);
	});

	test("knows every zone name the server's Intl reads", async ({ db }) => {
		const names = Intl.supportedValuesOf("timeZone");
		const rows = await db
			.selectNoFrom(
				sql<
					string[]
				>`array(select name from unnest(${names}::text[]) as listed(name)
					where name <> 'UTC'
					except select name from pg_timezone_names)`.as("missing"),
			)
			.executeTakeFirstOrThrow();
		expect(rows.missing).toEqual([]);
	});
});

/** The wall clock Postgres gives `instant` in each zone, as
 * `YYYY-MM-DD HH:MI`, in one query. */
async function postgresWallClocks(
	db: ExpressionCompileContext["db"],
	zones: readonly string[],
	instant: string,
): Promise<readonly string[]> {
	const row = await db
		.selectNoFrom(
			sql<
				string[]
			>`array(select to_char(timezone(zone, ${instant}::timestamptz), 'YYYY-MM-DD HH24:MI')
				from unnest(${zones}::text[]) with ordinality as listed(zone, position)
				order by position)`.as("read"),
		)
		.executeTakeFirstOrThrow();
	return row.read;
}

/** The wall clock `Intl` gives `instant` in `zone`, as `YYYY-MM-DD HH:MI`. */
function intlWallClock(zone: string, instant: string): string {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
		})
			.formatToParts(new Date(instant))
			.map((part) => [part.type, part.value]),
	);
	return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}
