// Structural binding tests. These exercise typed AST substitution and query
// composition; database matching and native CommCare acceptance are separate.
// Deliberately orphan references below test the defensive binder, not an app
// that the document validator would admit.

import {
	DummyDriver,
	Kysely,
	PostgresAdapter,
	PostgresIntrospector,
	PostgresQueryCompiler,
} from "kysely";
import { afterAll, describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, resolveCaseListConfig } from "@/lib/__tests__/docHelpers";
import {
	compilePredicate,
	type Database,
	subqueriesOf,
} from "@/lib/case-store/sql";
import { requireExpressionContext } from "@/lib/commcare/expressionContext";
import { composeXPathQueryEmission } from "@/lib/commcare/suite/case-search/xpathQuery";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import {
	advancedSearchInputDef,
	type CaseListConfig,
	type CaseType,
	exactMode,
	fuzzyDateMode,
	fuzzyMode,
	hiddenSearchInputDef,
	phoneticMode,
	plainColumn,
	rangeMode,
	searchInputDefSchema,
	simpleSearchInputDef,
	startsWithMode,
} from "@/lib/domain";
import {
	ancestorPath,
	and,
	arith,
	between,
	coalesce,
	concat,
	count,
	dateAdd,
	dateCoerce,
	dateLiteral,
	datetimeCoerce,
	datetimeLiteral,
	double,
	eq,
	exists,
	expressionSchema,
	formatDate,
	gt,
	gte,
	ifExpr,
	input,
	isBlank,
	isIn,
	literal,
	lt,
	match,
	matchAll,
	matchNone,
	missing,
	not,
	now,
	or,
	prop,
	relationStep,
	sessionContext,
	subcasePath,
	switchCase,
	switchExpr,
	term,
	today,
	whenInput,
	within,
} from "@/lib/domain/expression";
import type { LookupColumnId, LookupTableId } from "@/lib/domain/lookupIds";
import { proseText } from "@/lib/domain/prose";
import { assertAdmittedPreviewDoc } from "../../__tests__/fixtures/admittedDoc";
import {
	DATE_RANGE_INVALID_MESSAGE,
	DATE_RANGE_ORDER_MESSAGE,
	DATE_RANGE_PAIR_REQUIRED_MESSAGE,
	SearchInputValuesError,
} from "../dateRangeInputValidation";
import {
	bindSearchInputValuesInPredicate,
	composeRuntimeFilter as composeRuntimeFilterProduction,
	previewCaseStoreBindings,
	searchInputInstanceValues,
	searchInputValuesFromWire,
	searchInputValuesToWire,
	withSearchInputExpressionValues,
} from "../runtimeBindings";
import { ANDROID_RULES, WEB_APPS_RULES } from "./fixtures/previewDevices";

it("binds the worker's zone and the platform's day number epoch independently", () => {
	const session = { context: {}, user: {}, userPropertySlugs: {} };
	const zone = "America/New_York";
	for (const [rules, epoch] of [
		[ANDROID_RULES, "device-zone"],
		[WEB_APPS_RULES, "utc"],
	] as const) {
		expect(
			previewCaseStoreBindings(session, rules, [], new Map(), zone),
		).toMatchObject({
			viewerTimeZone: zone,
			dayNumberEpoch: epoch,
		});
	}
});

function composeRuntimeFilter(
	...args: Parameters<typeof composeRuntimeFilterProduction>
) {
	for (const input of args[0]) searchInputDefSchema.parse(input);
	const result = composeRuntimeFilterProduction(...args);
	expressionSchema.parse(result);
	return result;
}

describe("searchInputValues wire bridge", () => {
	// The bag is a `Map` in the client and must cross the Server Action
	// wire as a plain object, or React encodes the call as multipart —
	// which the edge WAF treats as header injection. These pin both the
	// shape (plain object, not a Map) and the round-trip identity the
	// running-app search depends on.
	it("encodes a Map to a plain object and back without loss", () => {
		const bag = new Map([
			["last_name", "OBrien"],
			["=from:dob", "2000-01-01"],
			["=to:dob", "2020-12-31"],
		]);
		const wire = searchInputValuesToWire(bag);
		// Plain object, not a Map — this is the property that keeps the
		// Server Action call off the multipart wire.
		expect(wire).toEqual({
			last_name: "OBrien",
			"=from:dob": "2000-01-01",
			"=to:dob": "2020-12-31",
		});
		expect(wire instanceof Map).toBe(false);
		expect(searchInputValuesFromWire(wire)).toEqual(bag);
	});

	it("round-trips an empty bag", () => {
		expect(searchInputValuesToWire(new Map())).toEqual({});
		expect(searchInputValuesFromWire({})).toEqual(new Map());
	});

	it("adds CommCare's bare daterange token only for two complete bounds", () => {
		const range = simpleSearchInputDef(
			testUuid("range"),
			"visit_dates",
			"Visit dates",
			"date-range",
			"visit_date",
		);
		const values = withSearchInputExpressionValues(
			[range],
			new Map([
				["=from:visit_dates", "2025-01-02"],
				["=to:visit_dates", "2025-03-04"],
			]),
		);

		expect(Object.fromEntries(values)).toEqual({
			"=from:visit_dates": "2025-01-02",
			"=to:visit_dates": "2025-03-04",
			visit_dates: "__range__2025-01-02__2025-03-04",
		});
	});

	it.each([
		["lower", new Map([["=from:visit_dates", "2025-01-02"]])],
		["upper", new Map([["=to:visit_dates", "2025-03-04"]])],
	] as const)(
		"keeps the bare daterange key absent for a %s-only range",
		(_side, raw) => {
			const range = simpleSearchInputDef(
				testUuid("range"),
				"visit_dates",
				"Visit dates",
				"date-range",
				"visit_date",
			);
			const values = withSearchInputExpressionValues([range], raw);

			expect(values.has("visit_dates")).toBe(false);
		},
	);

	it("searchInputInstanceValues keeps one field per prompt, a range as its wire scalar", () => {
		const range = simpleSearchInputDef(
			testUuid("range"),
			"visit_dates",
			"Visit dates",
			"date-range",
			"visit_date",
		);
		const values = searchInputInstanceValues(
			[range],
			new Map([
				["patient_name", "Zzz"],
				["=from:visit_dates", "2025-01-02"],
				["=to:visit_dates", "2025-03-04"],
			]),
		);
		expect(Object.fromEntries(values)).toEqual({
			patient_name: "Zzz",
			visit_dates: "__range__2025-01-02__2025-03-04",
		});
		expect(
			searchInputInstanceValues(
				[range],
				new Map([["=from:visit_dates", "2025-01-02"]]),
			).size,
		).toBe(0);
	});

	it("restores the tool's range bounds without consuming a real field with a suffix", () => {
		const range = simpleSearchInputDef(
			testUuid("range"),
			"visit",
			"Visit period",
			"date-range",
			"visit_date",
		);
		const note = simpleSearchInputDef(
			testUuid("note"),
			"visit:from",
			"Visit note",
			"text",
			"note",
		);
		const submitted = new Map([
			["visit:from", "2025-01-02"],
			["visit:to", "2025-03-04"],
		]);
		expect(
			searchInputInstanceValues([range], submitted, { tool: true }),
		).toEqual(new Map([["visit", "__range__2025-01-02__2025-03-04"]]));
		const both = new Map([
			["visit:from", "worker note"],
			["=from:visit", "2025-01-02"],
			["visit:to", "2025-03-04"],
		]);
		expect(
			searchInputInstanceValues([range, note], both, { tool: true }),
		).toEqual(
			new Map([
				["visit:from", "worker note"],
				["visit", "__range__2025-01-02__2025-03-04"],
			]),
		);
	});
});

const PATIENT = "patient";

const SQL_DB = subqueriesOf(
	new Kysely<Database>({
		dialect: {
			createAdapter: () => new PostgresAdapter(),
			createDriver: () => new DummyDriver(),
			createIntrospector: (db) => new PostgresIntrospector(db),
			createQueryCompiler: () => new PostgresQueryCompiler(),
		},
	}),
);

afterAll(async () => {
	await SQL_DB.destroy();
});

const CASE_TYPE_SCHEMAS = new Map<string, CaseType>([
	[
		PATIENT,
		{
			name: PATIENT,
			properties: [
				{ name: "dob", label: proseText("Date of birth"), data_type: "date" },
				{
					name: "visit_date",
					label: proseText("Visit date"),
					data_type: "date",
				},
				{ name: "field", label: proseText("Field"), data_type: "date" },
			],
		},
	],
]);

/** Wire comparison uses the actual module that owns these authored inputs. */
function wireFilterContext(config: CaseListConfig) {
	const moduleUuid = testUuid("runtime-binding-wire-module");
	const doc = assertAdmittedPreviewDoc(
		buildDoc({
			caseTypes: [
				{
					name: PATIENT,
					properties: [{ name: "region", label: "Region", data_type: "text" }],
				},
			],
			modules: [
				{
					uuid: moduleUuid,
					name: "Patients",
					caseType: PATIENT,
					caseListConfig: config,
					caseListMenuItem: {},
					forms: [],
				},
			],
		}),
	);
	return requireExpressionContext(doc, {
		entity: "module",
		uuid: moduleUuid,
		slot: "case_list_filter",
	});
}

describe("bindSearchInputValuesInPredicate", () => {
	const regionUuid = testUuid("region");
	const regionInput = simpleSearchInputDef(
		regionUuid,
		"region",
		"Region",
		"text",
		"region",
	);
	const wrappedFilter = whenInput(
		input(regionUuid),
		eq(prop(PATIENT, "region"), input(regionUuid)),
	);
	const knownInputs = new Set([regionUuid]);

	it("unwraps a matching gate and binds the answer verbatim", () => {
		// CommCare stores and interpolates the typed answer byte-for-byte
		// (`RemoteQuerySessionManager.answerUserPrompt`), so padding must
		// survive into the literal — a trimmed binding would show Preview
		// matches the deployed app never returns.
		expect(
			bindSearchInputValuesInPredicate(
				wrappedFilter,
				new Map([["region", "  north  "]]),
				knownInputs,
				[regionInput],
			),
		).toEqual(eq(prop(PATIENT, "region"), literal("  north  ")));
	});

	it("neutralizes a matching gate when its declared input is absent", () => {
		expect(
			bindSearchInputValuesInPredicate(wrappedFilter, new Map(), knownInputs, [
				regionInput,
			]),
		).toEqual(matchAll());
	});
});

describe("composeRuntimeFilter — empty-input contributions", () => {
	it("returns matchAll() when no search inputs are declared", () => {
		const result = composeRuntimeFilter(
			[],
			new Map(Object.entries({})),
			PATIENT,
		);
		expect(result).toEqual(matchAll());
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("returns matchAll() when every input value is empty / absent", () => {
		const inputs = [
			simpleSearchInputDef(testUuid("a"), "name", "Name", "text", "case_name"),
			simpleSearchInputDef(testUuid("b"), "status", "Status", "text", "status"),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({})),
			PATIENT,
		);
		expect(result).toEqual(matchAll());
	});

	it("treats an empty-string value as absent (per-input short-circuit)", () => {
		const inputs = [
			simpleSearchInputDef(testUuid("a"), "name", "Name", "text", "case_name"),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ name: "" })),
			PATIENT,
		);
		expect(result).toEqual(matchAll());
	});

	it("binds a whitespace-only value verbatim (device parity, not absence)", () => {
		// On the deployed app a whitespace answer still submits (web-apps
		// `encodeValue` treats `"   "` as provided), the search-input node
		// exists, and the comparison runs against the raw spelling —
		// matching nothing. Treating it as absent would make Preview show
		// every case where the real app shows none.
		const inputs = [
			simpleSearchInputDef(testUuid("a"), "name", "Name", "text", "case_name"),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ name: "   " })),
			PATIENT,
		);
		expect(result).toEqual(eq(prop(PATIENT, "case_name"), literal("   ")));
	});

	it("binds surrounding whitespace into the literal (device parity)", () => {
		// CommCare's runtime auto-match queries the raw answer, padding
		// included — `"  alice  "` misses unpadded rows on the deployed
		// app, so Preview must miss them too rather than quietly matching
		// the trimmed spelling.
		const inputs = [
			simpleSearchInputDef(testUuid("a"), "name", "Name", "text", "case_name"),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ name: "  alice  " })),
			PATIENT,
		);
		expect(result).toEqual(
			eq(prop(PATIENT, "case_name"), literal("  alice  ")),
		);
	});
});

describe("composeRuntimeFilter — simple arm, per-mode dispatch", () => {
	it("builds an `eq` clause for `exact` mode (explicit)", () => {
		const inputs = [
			simpleSearchInputDef(testUuid("a"), "name", "Name", "text", "case_name", {
				mode: exactMode(),
			}),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ name: "alice" })),
			PATIENT,
		);
		const expected = eq(prop(PATIENT, "case_name"), literal("alice"));
		expect(result).toEqual(expected);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("uses date-shaped whole-day bounds for an exact date property", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("day"),
				"visit_date",
				"Visit date",
				"date",
				"visit_date",
			),
		];
		const day = term(dateLiteral("2025-01-02"));
		const caseTypes = new Map([
			[
				PATIENT,
				{
					name: PATIENT,
					properties: [
						{
							name: "visit_date",
							label: proseText("Visit date"),
							data_type: "date" as const,
						},
					],
				},
			],
		]);
		const result = composeRuntimeFilter(
			inputs,
			new Map([["visit_date", "2025-01-02"]]),
			PATIENT,
			caseTypes,
		);

		expect(result).toEqual(
			and(
				gte(prop(PATIENT, "visit_date"), dateCoerce(day)),
				lt(
					prop(PATIENT, "visit_date"),
					dateAdd(dateCoerce(day), "days", term(literal(1))),
				),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("uses UTC datetime whole-day bounds for an exact custom datetime property", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("day"),
				"last_seen",
				"Last seen",
				"date",
				"last_seen",
			),
		];
		const day = term(dateLiteral("2025-01-02"));
		const caseTypes = new Map([
			[
				PATIENT,
				{
					name: PATIENT,
					properties: [
						{
							name: "last_seen",
							label: proseText("Last seen"),
							data_type: "datetime" as const,
						},
					],
				},
			],
		]);
		const result = composeRuntimeFilter(
			inputs,
			new Map([["last_seen", "2025-01-02"]]),
			PATIENT,
			caseTypes,
		);

		expect(result).toEqual(
			and(
				gte(prop(PATIENT, "last_seen"), datetimeCoerce(day)),
				lt(
					prop(PATIENT, "last_seen"),
					datetimeCoerce(dateAdd(dateCoerce(day), "days", term(literal(1)))),
				),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("uses the same UTC datetime bounds for indexed date_opened metadata", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("day"),
				"date_opened",
				"Date opened",
				"date",
				"date_opened",
			),
		];
		const day = term(dateLiteral("2025-01-02"));
		// Indexed metadata is an implicit runtime property and is absent from
		// the materializable custom-property schema passed to Preview.
		const caseTypes = new Map([[PATIENT, { name: PATIENT, properties: [] }]]);
		const result = composeRuntimeFilter(
			inputs,
			new Map([["date_opened", "2025-01-02"]]),
			PATIENT,
			caseTypes,
		);

		expect(result).toEqual(
			and(
				gte(prop(PATIENT, "date_opened"), datetimeCoerce(day)),
				lt(
					prop(PATIENT, "date_opened"),
					datetimeCoerce(dateAdd(dateCoerce(day), "days", term(literal(1)))),
				),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("drops a calendar-invalid exact date instead of querying with it", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("day"),
				"last_seen",
				"Last seen",
				"date",
				"last_seen",
			),
		];

		expect(
			composeRuntimeFilter(
				inputs,
				new Map([["last_seen", "2025-02-31"]]),
				PATIENT,
			),
		).toEqual(matchAll());
	});

	it("keeps both exact-date bounds inside one related-case quantifier", () => {
		const via = ancestorPath(relationStep("parent"));
		const inputs = [
			simpleSearchInputDef(
				testUuid("day"),
				"household_visit",
				"Household visit",
				"date",
				"last_seen",
				{ via },
			),
		];
		const day = term(dateLiteral("2025-01-02"));
		const caseTypes = new Map([
			[
				PATIENT,
				{
					name: PATIENT,
					parent_type: "household",
					properties: [],
				},
			],
			[
				"household",
				{
					name: "household",
					properties: [
						{
							name: "last_seen",
							label: proseText("Last seen"),
							data_type: "datetime" as const,
						},
					],
				},
			],
		]);

		const result = composeRuntimeFilter(
			inputs,
			new Map([["household_visit", "2025-01-02"]]),
			PATIENT,
			caseTypes,
		);
		expect(result).toEqual(
			exists(
				via,
				and(
					gte(prop("household", "last_seen"), datetimeCoerce(day)),
					lt(
						prop("household", "last_seen"),
						datetimeCoerce(dateAdd(dateCoerce(day), "days", term(literal(1)))),
					),
				),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("defaults to `exact` for `text` inputs when mode is absent", () => {
		// `APPLICABLE_SEARCH_MODES.text[0] === "exact"` — first entry is
		// the default. The result must be structurally identical to the
		// explicit-mode case above.
		const inputs = [
			simpleSearchInputDef(testUuid("a"), "name", "Name", "text", "case_name"),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ name: "alice" })),
			PATIENT,
		);
		expect(result).toEqual(eq(prop(PATIENT, "case_name"), literal("alice")));
	});

	it("defaults to `exact` for `barcode` inputs when mode is absent", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"barcode_id",
				"Barcode",
				"barcode",
				"barcode_id",
			),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ barcode_id: "BC-1234" })),
			PATIENT,
		);
		expect(result).toEqual(eq(prop(PATIENT, "barcode_id"), literal("BC-1234")));
	});

	it("builds a `fuzzy` `match` clause for `fuzzy` mode", () => {
		const inputs = [
			simpleSearchInputDef(testUuid("a"), "name", "Name", "text", "case_name", {
				mode: fuzzyMode(),
			}),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ name: "alic" })),
			PATIENT,
		);
		expect(result).toEqual(
			match(prop(PATIENT, "case_name"), literal("alic"), "fuzzy"),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("builds a `starts-with` `match` clause for `starts-with` mode", () => {
		const inputs = [
			simpleSearchInputDef(testUuid("a"), "name", "Name", "text", "case_name", {
				mode: startsWithMode(),
			}),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ name: "ali" })),
			PATIENT,
		);
		expect(result).toEqual(
			match(prop(PATIENT, "case_name"), literal("ali"), "starts-with"),
		);
	});

	it("builds a `phonetic` `match` clause for `phonetic` mode", () => {
		const inputs = [
			simpleSearchInputDef(testUuid("a"), "name", "Name", "text", "case_name", {
				mode: phoneticMode(),
			}),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ name: "alis" })),
			PATIENT,
		);
		expect(result).toEqual(
			match(prop(PATIENT, "case_name"), literal("alis"), "phonetic"),
		);
	});

	it("builds a `fuzzy-date` `match` clause for `fuzzy-date` mode", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"dob",
				"Date of Birth",
				"text",
				"dob",
				{
					mode: fuzzyDateMode(),
				},
			),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ dob: "2000-01-01" })),
			PATIENT,
		);
		expect(result).toEqual(
			match(prop(PATIENT, "dob"), literal("2000-01-01"), "fuzzy-date"),
		);
	});

	it("threads `via` (relation walk) into the `prop` reference", () => {
		const via = ancestorPath(relationStep("parent", "household"));
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"region",
				"Region",
				"text",
				"region",
				{
					via,
				},
			),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ region: "north" })),
			PATIENT,
		);
		expect(result).toEqual(eq(prop(PATIENT, "region", via), literal("north")));
		expect(expressionSchema.parse(result)).toEqual(result);
	});
});

describe("composeRuntimeFilter — range mode", () => {
	it("reads `:from` and `:to` keys for an explicit `range` mode on a date-range input", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"dob",
				"Date of Birth",
				"date-range",
				"dob",
				{ mode: rangeMode() },
			),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(
				Object.entries({
					"=from:dob": "2000-01-01",
					"=to:dob": "2010-12-31",
				}),
			),
			PATIENT,
			CASE_TYPE_SCHEMAS,
		);
		expect(result).toMatchObject({
			kind: "between",
			lowerInclusive: true,
			upperInclusive: true,
			lower: {
				kind: "term",
				term: { kind: "literal", value: "2000-01-01", data_type: "date" },
			},
			upper: {
				kind: "term",
				term: { kind: "literal", value: "2010-12-31", data_type: "date" },
			},
		});
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("defaults to `range` for `date-range` inputs (per-type default)", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"visit_dates",
				"Visit Dates",
				"date-range",
				"visit_date",
			),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(
				Object.entries({
					"=from:visit_dates": "2025-01-01",
					"=to:visit_dates": "2025-06-30",
				}),
			),
			PATIENT,
			CASE_TYPE_SCHEMAS,
		);
		expect(result).toMatchObject({
			kind: "between",
			lower: {
				kind: "term",
				term: { kind: "literal", value: "2025-01-01", data_type: "date" },
			},
			upper: {
				kind: "term",
				term: { kind: "literal", value: "2025-06-30", data_type: "date" },
			},
		});
	});

	it("includes the complete final UTC day when the range targets datetime", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"visit_window",
				"Visit window",
				"date-range",
				"visit_at",
			),
		];
		const datetimeSchemas = new Map<string, CaseType>([
			[
				PATIENT,
				{
					name: PATIENT,
					properties: [
						{
							name: "visit_at",
							label: proseText("Visit at"),
							data_type: "datetime",
						},
					],
				},
			],
		]);
		const lowerDay = term(dateLiteral("2025-01-01"));
		const upperDay = term(dateLiteral("2025-06-30"));
		const result = composeRuntimeFilter(
			inputs,
			new Map([
				["=from:visit_window", "2025-01-01"],
				["=to:visit_window", "2025-06-30"],
			]),
			PATIENT,
			datetimeSchemas,
		);

		expect(result).toEqual(
			and(
				gte(prop(PATIENT, "visit_at"), datetimeCoerce(lowerDay)),
				lt(
					prop(PATIENT, "visit_at"),
					datetimeCoerce(
						dateAdd(dateCoerce(upperDay), "days", term(literal(1))),
					),
				),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("rejects a lower-only draft because CommCare daterange requires a pair", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"visit_dates",
				"Visit Dates",
				"date-range",
				"visit_date",
			),
		];
		expect(() =>
			composeRuntimeFilter(
				inputs,
				new Map(Object.entries({ "=from:visit_dates": "2025-01-01" })),
				PATIENT,
				CASE_TYPE_SCHEMAS,
			),
		).toThrow(
			new SearchInputValuesError(
				new Map([["visit_dates", DATE_RANGE_PAIR_REQUIRED_MESSAGE]]),
			),
		);
	});

	it("rejects an upper-only draft because CommCare daterange requires a pair", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"visit_dates",
				"Visit Dates",
				"date-range",
				"visit_date",
			),
		];
		expect(() =>
			composeRuntimeFilter(
				inputs,
				new Map(Object.entries({ "=to:visit_dates": "2025-06-30" })),
				PATIENT,
				CASE_TYPE_SCHEMAS,
			),
		).toThrow(DATE_RANGE_PAIR_REQUIRED_MESSAGE);
	});

	it("returns matchAll() when both `:from` and `:to` are absent", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"visit_dates",
				"Visit Dates",
				"date-range",
				"visit_date",
			),
		];
		expect(
			composeRuntimeFilter(inputs, new Map(Object.entries({})), PATIENT),
		).toEqual(matchAll());
	});

	it("rejects malformed submitted bounds before they reach SQL", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"visit_dates",
				"Visit Dates",
				"date-range",
				"visit_date",
			),
		];
		// `2025-` is partially typed; `xx` is non-date. The editable form keeps
		// drafts, while the submission boundary rejects instead of silently
		// widening the query or crashing the SQL cast.
		expect(() =>
			composeRuntimeFilter(
				inputs,
				new Map(
					Object.entries({
						"=from:visit_dates": "2025-",
						"=to:visit_dates": "xx",
					}),
				),
				PATIENT,
				CASE_TYPE_SCHEMAS,
			),
		).toThrow(DATE_RANGE_INVALID_MESSAGE);
	});

	it("rejects calendar-invalid bounds (`2024-13-45` is not a real day)", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"visit_dates",
				"Visit Dates",
				"date-range",
				"visit_date",
			),
		];
		// `2024-13-45` matches the `YYYY-MM-DD` shape but has month
		// 13 + day 45. The calendar-correctness gate produces a repairable
		// input error before Postgres can surface an opaque cast failure.
		expect(() =>
			composeRuntimeFilter(
				inputs,
				new Map(
					Object.entries({
						"=from:visit_dates": "2024-13-45",
						"=to:visit_dates": "2024-02-30",
					}),
				),
				PATIENT,
				CASE_TYPE_SCHEMAS,
			),
		).toThrow(DATE_RANGE_INVALID_MESSAGE);
	});

	it("rejects a completed pair when one bound is malformed", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"visit_dates",
				"Visit Dates",
				"date-range",
				"visit_date",
			),
		];
		expect(() =>
			composeRuntimeFilter(
				inputs,
				new Map(
					Object.entries({
						"=from:visit_dates": "2025-01-01",
						"=to:visit_dates": "junk",
					}),
				),
				PATIENT,
				CASE_TYPE_SCHEMAS,
			),
		).toThrow(DATE_RANGE_INVALID_MESSAGE);
	});

	it("rejects a reversed pair instead of returning a mysterious empty list", () => {
		const inputs = [
			simpleSearchInputDef(
				testUuid("a"),
				"visit_dates",
				"Visit Dates",
				"date-range",
				"visit_date",
			),
		];
		expect(() =>
			composeRuntimeFilter(
				inputs,
				new Map(
					Object.entries({
						"=from:visit_dates": "2025-07-01",
						"=to:visit_dates": "2025-06-30",
					}),
				),
				PATIENT,
				CASE_TYPE_SCHEMAS,
			),
		).toThrow(DATE_RANGE_ORDER_MESSAGE);
	});
});

describe("composeRuntimeFilter — advanced arm substitution", () => {
	it.each([
		{
			label: "date result",
			left: dateAdd(
				term(input(testUuid("visit_day"))),
				"days",
				term(literal(1)),
			),
			right: term(dateLiteral("2026-07-18")),
			expectsTimestamp: false,
		},
		{
			label: "explicit datetime result",
			left: dateAdd(
				datetimeCoerce(term(input(testUuid("visit_day")))),
				"days",
				term(literal(1)),
			),
			right: term(datetimeLiteral("2026-07-18T00:00:00Z")),
			expectsTimestamp: true,
		},
	] as const)(
		"preserves a date widget through production binding and SQL compilation for a $label",
		({ left, right, expectsTimestamp }) => {
			const dateInput = advancedSearchInputDef(
				testUuid("visit_day"),
				"visit_day",
				"Visit day",
				"date",
				eq(left, right),
			);
			const bound = composeRuntimeFilter(
				[dateInput],
				new Map([["visit_day", "2026-07-17"]]),
				PATIENT,
				CASE_TYPE_SCHEMAS,
			);

			if (bound.kind !== "eq") {
				throw new Error(
					`Expected an equality predicate, received ${bound.kind}`,
				);
			}
			expect(bound.left).toMatchObject({
				kind: "date-add",
				date: expectsTimestamp
					? {
							kind: "datetime-coerce",
							value: {
								kind: "term",
								term: {
									kind: "literal",
									value: "2026-07-17",
									data_type: "date",
								},
							},
						}
					: {
							kind: "term",
							term: {
								kind: "literal",
								value: "2026-07-17",
								data_type: "date",
							},
						},
			});

			const compiled = SQL_DB.selectFrom("cases as c")
				.selectAll()
				.where(
					compilePredicate(bound, {
						reading: "search",
						db: SQL_DB,
						appId: "app-runtime-binding",
						projectId: "project-runtime-binding",
						anchorAlias: "c",
						caseTypeSchemas: CASE_TYPE_SCHEMAS,
						bindings: {},
					}),
				)
				.compile();

			expect(compiled.sql).toContain("make_interval(");
			expect(compiled.sql.includes("as timestamptz")).toBe(expectsTimestamp);
			if (!expectsTimestamp) expect(compiled.sql).toContain("as date");
		},
	);

	it("keeps zero-ref advanced predicates present in both Preview and wire", () => {
		const advanced = advancedSearchInputDef(
			testUuid("unused_prompt"),
			"unused_prompt",
			"Optional prompt",
			"text",
			eq(prop(PATIENT, "status"), literal("open")),
		);
		const config = resolveCaseListConfig({
			columns: [
				plainColumn(testUuid("binding-wire-name"), "case_name", "Name"),
			],
			searchInputs: [advanced],
		}) satisfies CaseListConfig;

		expect(composeRuntimeFilter([advanced], new Map(), PATIENT)).toEqual(
			eq(prop(PATIENT, "status"), literal("open")),
		);
		const wire = composeXPathQueryEmission(
			config,
			PATIENT,
			wireFilterContext(config),
		)
			?.clauseWrappers.map(
				(clause) => serializeWire(clause, { target: "suite" }).text,
			)
			.join("\n");
		expect(wire).toContain("status = 'open'");
		expect(wire).not.toContain("unused_prompt");
	});

	it("uses the authored sibling gate in both Preview and wire, never the owner", () => {
		const advanced = advancedSearchInputDef(
			testUuid("unused_prompt"),
			"unused_prompt",
			"Optional prompt",
			"text",
			whenInput(
				input(testUuid("region")),
				eq(prop(PATIENT, "case_name"), input(testUuid("region"))),
			),
		);
		const region = simpleSearchInputDef(
			testUuid("region"),
			"region",
			"Region",
			"text",
			"region",
		);
		const config = resolveCaseListConfig({
			columns: [
				plainColumn(testUuid("binding-wire-name"), "case_name", "Name"),
			],
			searchInputs: [advanced, region],
		}) satisfies CaseListConfig;

		expect(
			composeRuntimeFilter(
				[advanced, region],
				new Map([["region", "north"]]),
				PATIENT,
			),
		).toEqual(
			and(
				eq(prop(PATIENT, "case_name"), literal("north")),
				eq(prop(PATIENT, "region"), literal("north")),
			),
		);
		const wire = composeXPathQueryEmission(
			config,
			PATIENT,
			wireFilterContext(config),
		)
			?.clauseWrappers.map(
				(clause) => serializeWire(clause, { target: "suite" }).text,
			)
			.join("\n");
		expect(wire).toContain("@name = 'region'");
		expect(wire).not.toContain("unused_prompt");
	});

	it("binds a wrapped completed date range with CommCare's scalar token", () => {
		const advanced = advancedSearchInputDef(
			testUuid("visit_dates"),
			"visit_dates",
			"Visit dates",
			"date-range",
			whenInput(
				input(testUuid("visit_dates")),
				eq(prop(PATIENT, "range_token"), input(testUuid("visit_dates"))),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map([
				["=from:visit_dates", "2025-01-02"],
				["=to:visit_dates", "2025-03-04"],
			]),
			PATIENT,
		);

		expect(result).toEqual(
			eq(
				prop(PATIENT, "range_token"),
				literal("__range__2025-01-02__2025-03-04"),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("substitutes a value-position `input(name)` term across `compare`", () => {
		// Authored predicate: `prop("case_name") === input("name_search")`.
		const advanced = advancedSearchInputDef(
			testUuid("name_search"),
			"name_search",
			"Name search",
			"text",
			eq(prop(PATIENT, "case_name"), input(testUuid("name_search"))),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ name_search: "alice" })),
			PATIENT,
		);
		// Substitution replaces `term(input("name_search"))` with
		// `term(literal("alice"))`. `prop("case_name")` is unchanged.
		expect(result).toEqual(eq(prop(PATIENT, "case_name"), literal("alice")));
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("substitutes through `match.value`", () => {
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			match(prop(PATIENT, "case_name"), input(testUuid("q")), "fuzzy"),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "alic" })),
			PATIENT,
		);
		expect(result).toEqual(
			match(prop(PATIENT, "case_name"), literal("alic"), "fuzzy"),
		);
	});

	it("substitutes through nested `and`/`or` clauses", () => {
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			and(
				eq(prop(PATIENT, "status"), literal("open")),
				or(
					eq(prop(PATIENT, "case_name"), input(testUuid("q"))),
					eq(prop(PATIENT, "alias"), input(testUuid("q"))),
				),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "alice" })),
			PATIENT,
		);
		expect(result).toEqual(
			and(
				eq(prop(PATIENT, "status"), literal("open")),
				or(
					eq(prop(PATIENT, "case_name"), literal("alice")),
					eq(prop(PATIENT, "alias"), literal("alice")),
				),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("substitutes through `arith` operands inside a comparison (cross-family)", () => {
		const advanced = advancedSearchInputDef(
			testUuid("min_age"),
			"min_age",
			"Min age",
			"text",
			// `(prop("age") + input("min_age")) > literal(0)` — the
			// input sits inside an arith operand, which sits in the
			// left-side of a comparison. Substitution must reach
			// through arith into the term arm.
			eq(
				arith(
					"+",
					term(prop(PATIENT, "age")),
					term(input(testUuid("min_age"))),
				),
				literal(0),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ min_age: "5" })),
			PATIENT,
		);
		expect(result).toEqual(
			eq(
				arith("+", term(prop(PATIENT, "age")), term(literal("5"))),
				literal(0),
			),
		);
	});

	it("substitutes through `if.cond` (cross-family Predicate slot)", () => {
		// Authored predicate uses `ifExpr` in a value position:
		// `eq(if(prop("case_name") === input("q"), literal("yes"),
		// literal("no")), literal("yes"))`. Substitution must reach
		// into the `if.cond` predicate slot via the cross-family
		// recursion path.
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			eq(
				ifExpr(
					eq(prop(PATIENT, "case_name"), input(testUuid("q"))),
					term(literal("yes")),
					term(literal("no")),
				),
				literal("yes"),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "alice" })),
			PATIENT,
		);
		expect(result).toEqual(
			eq(
				ifExpr(
					eq(prop(PATIENT, "case_name"), literal("alice")),
					term(literal("yes")),
					term(literal("no")),
				),
				literal("yes"),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("substitutes through `switch.cases[].then` and `switch.fallback`", () => {
		const advanced = advancedSearchInputDef(
			testUuid("alias"),
			"alias",
			"Alias",
			"text",
			eq(
				switchExpr(
					term(prop(PATIENT, "tier")),
					[switchCase(literal("vip"), term(input(testUuid("alias"))))],
					term(input(testUuid("alias"))),
				),
				literal("alice"),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ alias: "ALICE-VIP" })),
			PATIENT,
		);
		expect(result).toEqual(
			eq(
				switchExpr(
					term(prop(PATIENT, "tier")),
					[switchCase(literal("vip"), term(literal("ALICE-VIP")))],
					term(literal("ALICE-VIP")),
				),
				literal("alice"),
			),
		);
	});

	it("substitutes through `count.where` (cross-family Predicate slot)", () => {
		// `count(subcasePath("parent"), where: status === input("status_filter"))`
		// inside a comparison.
		const advanced = advancedSearchInputDef(
			testUuid("status_filter"),
			"status_filter",
			"Filter",
			"text",
			gt(
				count(
					subcasePath("parent", "household"),
					eq(prop("household", "owner"), input(testUuid("status_filter"))),
				),
				literal(0),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ status_filter: "alice@example.com" })),
			PATIENT,
		);
		expect(result).toEqual(
			gt(
				count(
					subcasePath("parent", "household"),
					eq(prop("household", "owner"), literal("alice@example.com")),
				),
				literal(0),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("substitutes inside a `not(...)` clause", () => {
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			not(eq(prop(PATIENT, "case_name"), input(testUuid("q")))),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "alice" })),
			PATIENT,
		);
		expect(result).toEqual(
			not(eq(prop(PATIENT, "case_name"), literal("alice"))),
		);
	});

	it("resolves a matching `whenInputPresent` gate after binding", () => {
		// A schema-valid input-dependent advanced predicate carries a matching
		// structural gate. Preview already knows the submitted value, so the
		// gate must unwrap before the predicate reaches the SQL compiler.
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			whenInput(
				input(testUuid("q")),
				eq(prop(PATIENT, "case_name"), input(testUuid("q"))),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "alice" })),
			PATIENT,
		);
		expect(result).toEqual(eq(prop(PATIENT, "case_name"), literal("alice")));
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("resolves cross-input gates only from their own submitted values", () => {
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			whenInput(
				input(testUuid("q")),
				and(
					eq(prop(PATIENT, "case_name"), input(testUuid("q"))),
					whenInput(
						input(testUuid("region")),
						eq(prop(PATIENT, "region"), input(testUuid("region"))),
					),
				),
			),
		);
		const region = simpleSearchInputDef(
			testUuid("region"),
			"region",
			"Region",
			"text",
			"region",
		);

		const withoutRegion = composeRuntimeFilter(
			[advanced, region],
			new Map(Object.entries({ q: "alice" })),
			PATIENT,
		);
		expect(withoutRegion).toEqual(
			and(eq(prop(PATIENT, "case_name"), literal("alice")), matchAll()),
		);

		const withRegion = composeRuntimeFilter(
			[advanced, region],
			new Map(Object.entries({ q: "alice", region: "north" })),
			PATIENT,
		);
		expect(withRegion).toEqual(
			and(
				and(
					eq(prop(PATIENT, "case_name"), literal("alice")),
					eq(prop(PATIENT, "region"), literal("north")),
				),
				eq(prop(PATIENT, "region"), literal("north")),
			),
		);
		expect(expressionSchema.parse(withRegion)).toEqual(withRegion);
	});

	it("leaves orphan `input(other)` references untouched", () => {
		// The author's predicate references TWO inputs by name (`q` and
		// `region`). Only `q` is declared in this test's input list, so
		// only `input("q")` substitutes; `input("region")` stays as-is.
		// (The validator catches structurally-orphan refs at parse
		// time; this test confirms the runtime substitution doesn't
		// silently rewrite a different input's ref.)
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			and(
				eq(prop(PATIENT, "case_name"), input(testUuid("q"))),
				eq(prop(PATIENT, "region"), input(testUuid("region"))),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "alice" })),
			PATIENT,
		);
		expect(result).toEqual(
			and(
				eq(prop(PATIENT, "case_name"), literal("alice")),
				eq(prop(PATIENT, "region"), input(testUuid("region"))),
			),
		);
	});

	it("binds an unanswered advanced input as empty instead of inventing an owner gate", () => {
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			eq(prop(PATIENT, "case_name"), input(testUuid("q"))),
		);
		expect(
			composeRuntimeFilter([advanced], new Map(Object.entries({})), PATIENT),
		).toEqual(eq(prop(PATIENT, "case_name"), literal("")));
	});

	it("always evaluates a zero-ref advanced predicate", () => {
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			eq(prop(PATIENT, "status"), literal("active")),
		);

		expect(
			composeRuntimeFilter([advanced], new Map(Object.entries({})), PATIENT),
		).toEqual(eq(prop(PATIENT, "status"), literal("active")));
	});

	it("evaluates an advanced predicate from a populated sibling when its owner is empty", () => {
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			whenInput(
				input(testUuid("region")),
				eq(prop(PATIENT, "case_name"), input(testUuid("region"))),
			),
		);
		const region = simpleSearchInputDef(
			testUuid("region"),
			"region",
			"Region",
			"text",
			"region",
		);

		expect(
			composeRuntimeFilter(
				[advanced, region],
				new Map(Object.entries({ region: "north" })),
				PATIENT,
			),
		).toEqual(
			and(
				eq(prop(PATIENT, "case_name"), literal("north")),
				eq(prop(PATIENT, "region"), literal("north")),
			),
		);
	});

	it("substitutes through `is-blank.left` (advanced arm)", () => {
		// `isBlank(input("q"))` — substitution replaces the value-
		// position term with a literal. Structurally degenerate at
		// runtime (asking "is the literal 'alice' blank") but
		// semantically faithful: the AST is preserved through the
		// substitution.
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			isBlank(input(testUuid("q"))),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "alice" })),
			PATIENT,
		);
		expect(result).toEqual(isBlank(literal("alice")));
	});

	it("substitutes through `concat.parts` (advanced arm)", () => {
		// `eq(concat(prop("case_name"), input("suffix")), literal("alice-vip"))` —
		// the input ref sits inside one of the variadic `concat` parts.
		// Substitution must reach into every part position.
		const advanced = advancedSearchInputDef(
			testUuid("suffix"),
			"suffix",
			"Suffix",
			"text",
			eq(
				concat(
					term(prop(PATIENT, "case_name")),
					term(input(testUuid("suffix"))),
				),
				literal("alice-vip"),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ suffix: "-vip" })),
			PATIENT,
		);
		expect(result).toEqual(
			eq(
				concat(term(prop(PATIENT, "case_name")), term(literal("-vip"))),
				literal("alice-vip"),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("substitutes through `coalesce.values` (advanced arm)", () => {
		// Variadic `coalesce` — substitute through every fallback slot.
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			eq(
				coalesce(
					term(input(testUuid("q"))),
					term(prop(PATIENT, "default_name")),
				),
				literal("alice"),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "alice" })),
			PATIENT,
		);
		expect(result).toEqual(
			eq(
				coalesce(term(literal("alice")), term(prop(PATIENT, "default_name"))),
				literal("alice"),
			),
		);
	});

	it("substitutes through `format-date.date` (advanced arm)", () => {
		// `format-date` carries a single `date` slot; the input ref
		// drives the date value.
		const advanced = advancedSearchInputDef(
			testUuid("raw_date"),
			"raw_date",
			"Raw date",
			"text",
			eq(
				formatDate(term(input(testUuid("raw_date"))), "iso"),
				literal("2025-01-01"),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ raw_date: "2025-01-01" })),
			PATIENT,
		);
		expect(result).toEqual(
			eq(formatDate(term(literal("2025-01-01")), "iso"), literal("2025-01-01")),
		);
	});

	it("substitutes through `within-distance.center` (advanced arm)", () => {
		// The `center` slot accepts an `Expression`; an
		// input-ref-driven center expression is the load-bearing case
		// for runtime distance filtering.
		const advanced = advancedSearchInputDef(
			testUuid("user_location"),
			"user_location",
			"User location",
			"text",
			within(
				prop("clinic", "location"),
				input(testUuid("user_location")),
				50,
				"miles",
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ user_location: "37.7749,-122.4194" })),
			PATIENT,
		);
		expect(result).toEqual(
			within(
				prop("clinic", "location"),
				literal("37.7749,-122.4194"),
				50,
				"miles",
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("substitutes through `in.left` and preserves the literal-only `values` slot", () => {
		// `in.left` is an `Expression` — substitution reaches it.
		// `in.values` is literal-only (schema-enforced); the runtime
		// passes the values list through unchanged.
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			isIn(
				term(input(testUuid("q"))),
				literal("alice"),
				literal("bob"),
				literal("carol"),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "alice" })),
			PATIENT,
		);
		expect(result).toEqual(
			isIn(
				term(literal("alice")),
				literal("alice"),
				literal("bob"),
				literal("carol"),
			),
		);
	});

	it("substitutes through `between` bounds (advanced arm)", () => {
		// `between.lower` / `between.upper` are value-expression slots;
		// an input-ref-driven bound exercises both.
		const advanced = advancedSearchInputDef(
			testUuid("max_age"),
			"max_age",
			"Max age",
			"text",
			between(prop(PATIENT, "age"), {
				lower: literal(0),
				upper: term(input(testUuid("max_age"))),
			}),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ max_age: "100" })),
			PATIENT,
		);
		expect(result).toEqual(
			between(prop(PATIENT, "age"), {
				lower: literal(0),
				upper: term(literal("100")),
			}),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("substitutes through `between.left` (advanced arm)", () => {
		// Pins the `between.left` substitution path independently from
		// the bound-substitution test above. A regression that dropped
		// the `left: substituteInputInExpression(...)` recursion and
		// replaced it with `predicate.left` would compile cleanly and
		// pass the previous test (whose input ref sits in `upper`).
		const advanced = advancedSearchInputDef(
			testUuid("age"),
			"age",
			"Age",
			"text",
			between(input(testUuid("age")), {
				lower: literal(0),
				upper: literal(100),
			}),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ age: "42" })),
			PATIENT,
		);
		expect(result).toEqual(
			between(literal("42"), {
				lower: literal(0),
				upper: literal(100),
			}),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("substitutes through `gt` (a comparison-family alias) inside an `and`", () => {
		// Verifies the comparison family's `gt` arm specifically — the
		// switch handles all six comparison kinds via one fall-through,
		// so any of `gt` / `gte` / `lt` / `lte` exercises the same
		// branch. `gt` is the most idiomatic age-gate example.
		const advanced = advancedSearchInputDef(
			testUuid("min_age"),
			"min_age",
			"Min age",
			"text",
			and(
				gt(prop(PATIENT, "age"), term(input(testUuid("min_age")))),
				eq(prop(PATIENT, "status"), literal("open")),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ min_age: "18" })),
			PATIENT,
		);
		expect(result).toEqual(
			and(
				gt(prop(PATIENT, "age"), term(literal("18"))),
				eq(prop(PATIENT, "status"), literal("open")),
			),
		);
	});
});

describe("composeRuntimeFilter — mixed-arm composition", () => {
	it("AND-composes simple + advanced contributions in declaration order", () => {
		const simple = simpleSearchInputDef(
			testUuid("a"),
			"status",
			"Status",
			"text",
			"status",
		);
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			match(prop(PATIENT, "case_name"), input(testUuid("q")), "fuzzy"),
		);
		const result = composeRuntimeFilter(
			[simple, advanced],
			new Map(Object.entries({ status: "open", q: "alice" })),
			PATIENT,
		);
		expect(result).toEqual(
			and(
				eq(prop(PATIENT, "status"), literal("open")),
				match(prop(PATIENT, "case_name"), literal("alice"), "fuzzy"),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("collapses to the lone clause when only one input contributes", () => {
		// `and(...)` reduces a one-clause conjunction to the lone
		// clause (per `lib/domain/expression/reduction.ts`). The result
		// should be the bare `eq` clause, not a one-clause `and`
		// envelope.
		const inputs = [
			simpleSearchInputDef(testUuid("a"), "status", "Status", "text", "status"),
			simpleSearchInputDef(testUuid("b"), "name", "Name", "text", "case_name"),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ status: "open" })),
			PATIENT,
		);
		expect(result).toEqual(eq(prop(PATIENT, "status"), literal("open")));
		expect(result.kind).toBe("eq");
	});

	it("composes range + advanced inputs into one AND chain", () => {
		const simple = simpleSearchInputDef(
			testUuid("a"),
			"visit_dates",
			"Visit Dates",
			"date-range",
			"visit_date",
		);
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			eq(prop(PATIENT, "case_name"), input(testUuid("q"))),
		);
		const result = composeRuntimeFilter(
			[simple, advanced],
			new Map(
				Object.entries({
					"=from:visit_dates": "2025-01-01",
					"=to:visit_dates": "2025-12-31",
					q: "alice",
				}),
			),
			PATIENT,
			CASE_TYPE_SCHEMAS,
		);
		// The range arm contributes a between; the advanced arm
		// contributes an eq with the substituted literal. The two
		// AND-compose.
		expect(result.kind).toBe("and");
		if (result.kind === "and") {
			expect(result.clauses).toHaveLength(2);
			expect(result.clauses[0]).toMatchObject({
				kind: "between",
				lower: {
					kind: "term",
					term: { kind: "literal", value: "2025-01-01", data_type: "date" },
				},
				upper: {
					kind: "term",
					term: { kind: "literal", value: "2025-12-31", data_type: "date" },
				},
			});
			expect(result.clauses[1]).toEqual(
				eq(prop(PATIENT, "case_name"), literal("alice")),
			);
		}
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("unwraps to the lone clause when one input is populated and others are empty", () => {
		// The `name` input is populated; the `status` input is empty.
		// Only `name` contributes; the result collapses to the lone
		// clause (single-clause `and` reduction).
		const inputs = [
			simpleSearchInputDef(testUuid("a"), "status", "Status", "text", "status"),
			simpleSearchInputDef(testUuid("b"), "name", "Name", "text", "case_name"),
			simpleSearchInputDef(testUuid("c"), "alias", "Alias", "text", "alias"),
		];
		const result = composeRuntimeFilter(
			inputs,
			new Map(Object.entries({ name: "alice", status: "", alias: "" })),
			PATIENT,
		);
		expect(result).toEqual(eq(prop(PATIENT, "case_name"), literal("alice")));
	});
});

describe("composeRuntimeFilter — advanced arm rewriter, Predicate-side arm coverage", () => {
	// Exhaustive-switch coverage in the AST rewriter catches missing-arm
	// regressions at compile time, but existing-arm regressions (wrong
	// slot recursed, wrong slot preserved) compile cleanly. The tests
	// below pin per-arm rewrite behavior so a future edit that breaks
	// one arm fails one named test rather than slipping past as a
	// silent miscompile.

	it("substitutes through `missing.where` (advanced arm)", () => {
		// `missing.where` is a `Predicate` (cross-family). The
		// `via` slot is a `RelationPath` and carries no input refs.
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			missing(
				subcasePath("parent", "household"),
				eq(prop("household", "owner"), input(testUuid("q"))),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "alice@example.com" })),
			PATIENT,
		);
		expect(result).toEqual(
			missing(
				subcasePath("parent", "household"),
				eq(prop("household", "owner"), literal("alice@example.com")),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("preserves `match-all` unchanged when wrapped in an advanced predicate", () => {
		// `match-all` is a discriminator-only sentinel; the rewriter
		// hits the no-op return arm and the sentinel node flows
		// through unchanged. The wrapping `and` puts a substitutable
		// sibling next to it so the rewriter must actually recurse
		// through both clauses — a regression that touches the
		// sentinel surfaces as a structural mismatch on the `and.clauses[0]`
		// slot. The builder's `reduceAndImpl` only collapses
		// empty / single-clause inputs (per `lib/domain/expression/reduction.ts`),
		// so the constructed multi-clause `and` keeps the sentinel
		// at index 0 and substitution flows through to index 1.
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			and(matchAll(), eq(prop(PATIENT, "case_name"), input(testUuid("q")))),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "alice" })),
			PATIENT,
		);
		expect(result).toEqual(
			and(matchAll(), eq(prop(PATIENT, "case_name"), literal("alice"))),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("preserves `match-none` unchanged when wrapped in an advanced predicate", () => {
		// Symmetric to the match-all test — `match-none` flows
		// through the rewriter's no-op return arm. `or` keeps both
		// clauses intact (the builder reducer doesn't drop sentinels
		// from a multi-clause envelope), so the sentinel survives at
		// index 0 and substitution flows through to index 1.
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			or(matchNone(), eq(prop(PATIENT, "case_name"), input(testUuid("q")))),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "alice" })),
			PATIENT,
		);
		expect(result).toEqual(
			or(matchNone(), eq(prop(PATIENT, "case_name"), literal("alice"))),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});
});

describe("composeRuntimeFilter — advanced arm rewriter, value-expression arm coverage", () => {
	it("substitutes through `date-add` operands (both `date` AND `quantity` slots)", () => {
		// Two-input fixture so we can pin that BOTH the `date` slot
		// and the `quantity` slot recurse. A single-input + single-
		// slot fixture would let a regression that recurses only one
		// slot pass; the two-slot pin catches that bug class.
		const advanced = advancedSearchInputDef(
			testUuid("base"),
			"base",
			"Base date",
			"date",
			eq(
				dateAdd(
					term(input(testUuid("base"))),
					"days",
					term(input(testUuid("offset"))),
				),
				literal("2025-01-15"),
			),
		);
		const offset = simpleSearchInputDef(
			testUuid("offset"),
			"offset",
			"Offset",
			"text",
			"offset",
		);
		const result = bindSearchInputValuesInPredicate(
			advanced.predicate,
			new Map([
				["base", "2025-01-01"],
				["offset", "14"],
			]),
			new Set([advanced.uuid, offset.uuid]),
			[advanced, offset],
		);
		expect(result).toEqual(
			eq(
				dateAdd(term(dateLiteral("2025-01-01")), "days", term(literal("14"))),
				literal("2025-01-15"),
			),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("substitutes through `date-add`'s `quantity` slot when the input drives that operand", () => {
		// Sister test: substitution lands on the `quantity` slot when
		// the input ref sits there. Combined with the previous test,
		// both slots have explicit coverage.
		const advanced = advancedSearchInputDef(
			testUuid("offset"),
			"offset",
			"Offset",
			"text",
			eq(
				dateAdd(
					term(prop(PATIENT, "dob")),
					"days",
					term(input(testUuid("offset"))),
				),
				literal("2025-01-15"),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ offset: "30" })),
			PATIENT,
		);
		expect(result).toEqual(
			eq(
				dateAdd(term(prop(PATIENT, "dob")), "days", term(literal("30"))),
				literal("2025-01-15"),
			),
		);
	});

	it("substitutes through `date-coerce.value` (advanced arm)", () => {
		const advanced = advancedSearchInputDef(
			testUuid("raw"),
			"raw",
			"Raw date",
			"text",
			eq(dateCoerce(term(input(testUuid("raw")))), literal("2025-01-01")),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ raw: "2025-01-01" })),
			PATIENT,
		);
		expect(result).toEqual(
			eq(dateCoerce(term(literal("2025-01-01"))), literal("2025-01-01")),
		);
	});

	it("substitutes through `datetime-coerce.value` (advanced arm)", () => {
		const advanced = advancedSearchInputDef(
			testUuid("raw"),
			"raw",
			"Raw datetime",
			"text",
			eq(
				datetimeCoerce(term(input(testUuid("raw")))),
				literal("2025-01-01T00:00:00"),
			),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ raw: "2025-01-01T00:00:00" })),
			PATIENT,
		);
		expect(result).toEqual(
			eq(
				datetimeCoerce(term(literal("2025-01-01T00:00:00"))),
				literal("2025-01-01T00:00:00"),
			),
		);
	});

	it("substitutes through `double.value` (advanced arm)", () => {
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			eq(double(term(input(testUuid("q")))), literal(42)),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "42" })),
			PATIENT,
		);
		expect(result).toEqual(eq(double(term(literal("42"))), literal(42)));
	});

	it("preserves `today` unchanged (no-op return arm)", () => {
		// `today` is a discriminator-only constant — no slots, no
		// substitution. The rewriter hits the no-op return arm and
		// the AST flows through unchanged.
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			eq(today(), term(input(testUuid("q")))),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "2025-01-01" })),
			PATIENT,
		);
		// `today()` survives untouched; `input("q")` substitutes.
		expect(result).toEqual(eq(today(), term(literal("2025-01-01"))));
	});

	it("preserves `now` unchanged (no-op return arm)", () => {
		// Symmetric to the `today` test — `now` is a discriminator-
		// only constant.
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			eq(now(), term(input(testUuid("q")))),
		);
		const result = composeRuntimeFilter(
			[advanced],
			new Map(Object.entries({ q: "2025-01-01T00:00:00" })),
			PATIENT,
		);
		expect(result).toEqual(eq(now(), term(literal("2025-01-01T00:00:00"))));
	});
});

describe("composeRuntimeFilter — choice and hidden prompts", () => {
	// A lookup-backed choice prompt stores the chosen row's VALUE column, so
	// the runtime compares the case property against that stored value. The
	// table identity only shapes the widget's choices; the filter never
	// reads the table.
	const REGIONS = "00000000-0000-7000-8000-0000000000c1" as LookupTableId;
	const REGION_VALUE = "10000000-0000-7000-8000-0000000000c2" as LookupColumnId;
	const REGION_LABEL = "10000000-0000-7000-8000-0000000000c3" as LookupColumnId;
	const OPTIONS = {
		kind: "lookup",
		tableId: REGIONS,
		valueColumnId: REGION_VALUE,
		labelColumnId: REGION_LABEL,
	} as const;

	const single = simpleSearchInputDef(
		testUuid("region"),
		"region",
		"Region",
		"select",
		"region",
		{ options: OPTIONS },
	);
	const several = simpleSearchInputDef(
		testUuid("regions"),
		"region",
		"Regions",
		"multi-select",
		"region",
		{ options: OPTIONS },
	);

	it("compiles a `select` answer as equality on the property", () => {
		const result = composeRuntimeFilter(
			[single],
			new Map(Object.entries({ region: "north" })),
			PATIENT,
		);
		expect(result).toEqual(eq(prop(PATIENT, "region"), literal("north")));
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("binds nothing for an unanswered `select`", () => {
		expect(
			composeRuntimeFilter(
				[single],
				new Map(Object.entries({ region: "" })),
				PATIENT,
			),
		).toEqual(matchAll());
		expect(composeRuntimeFilter([single], new Map(), PATIENT)).toEqual(
			matchAll(),
		);
	});

	it("compiles a `multi-select` answer as any-of over its `#,#`-joined tokens", () => {
		// CommCare stores several chosen values as one `#,#`-joined answer and
		// splits it into repeated query parameters, which the search endpoint
		// matches as any-of (`RemoteQuerySessionManager.extractMultipleChoices`).
		const result = composeRuntimeFilter(
			[several],
			new Map(Object.entries({ region: "north#,#south" })),
			PATIENT,
		);
		expect(result).toEqual(
			isIn(prop(PATIENT, "region"), literal("north"), literal("south")),
		);
		expect(expressionSchema.parse(result)).toEqual(result);
	});

	it("compiles a single `multi-select` token as a one-member any-of", () => {
		expect(
			composeRuntimeFilter(
				[several],
				new Map(Object.entries({ region: "north" })),
				PATIENT,
			),
		).toEqual(isIn(prop(PATIENT, "region"), literal("north")));
	});

	it("binds nothing for an unanswered `multi-select`", () => {
		expect(
			composeRuntimeFilter(
				[several],
				new Map(Object.entries({ region: "" })),
				PATIENT,
			),
		).toEqual(matchAll());
	});

	it("never lets a hidden input contribute a filter of its own", () => {
		// A hidden input seeds the search-input instance; it names no case
		// property, so even a resolved value adds no clause.
		const hidden = hiddenSearchInputDef(
			testUuid("searched_by"),
			"searched_by",
			"Searched by",
			term(sessionContext("username")),
		);
		expect(
			composeRuntimeFilter(
				[hidden],
				new Map(Object.entries({ searched_by: "asha" })),
				PATIENT,
			),
		).toEqual(matchAll());
	});

	it("exposes a hidden input's value to sibling `input(...)` reads", () => {
		const hiddenUuid = testUuid("searched_by");
		const hidden = hiddenSearchInputDef(
			hiddenUuid,
			"searched_by",
			"Searched by",
			term(sessionContext("username")),
		);
		const advanced = advancedSearchInputDef(
			testUuid("q"),
			"q",
			"Query",
			"text",
			eq(prop(PATIENT, "registered_by"), input(hiddenUuid)),
		);

		expect(
			composeRuntimeFilter(
				[hidden, advanced],
				new Map(Object.entries({ searched_by: "asha" })),
				PATIENT,
			),
		).toEqual(eq(prop(PATIENT, "registered_by"), literal("asha")));
	});
});

// Web Apps sends a ticked "search for blank" as a blank value before the
// answer (`query.js::encodeValue`): CommCare HQ reads it as "blank, or
// matches", and a condition reading the field reads the joined value.
describe("search for blank", () => {
	const village = simpleSearchInputDef(
		testUuid("v"),
		"village",
		"Village",
		"text",
		"village",
		{ allowBlank: true },
	);
	const property = prop(PATIENT, "village");

	it("matches the property blank, or the answer, where the box is ticked", () => {
		expect(
			composeRuntimeFilter(
				[village],
				new Map([
					["village", "Kibera"],
					["=blank:village", "true"],
				]),
				PATIENT,
			),
		).toEqual(or(isBlank(property), eq(property, literal("Kibera"))));
	});

	it("matches the property blank where the box is ticked with no answer", () => {
		expect(
			composeRuntimeFilter(
				[village],
				new Map([["=blank:village", "true"]]),
				PATIENT,
			),
		).toEqual(isBlank(property));
	});

	it("matches the answer alone where the box is not ticked", () => {
		expect(
			composeRuntimeFilter(
				[village],
				new Map([["village", "Kibera"]]),
				PATIENT,
			),
		).toEqual(eq(property, literal("Kibera")));
	});

	it("reads no blank for a field that does not allow it", () => {
		const plain = simpleSearchInputDef(
			testUuid("v"),
			"village",
			"Village",
			"text",
			"village",
		);
		expect(
			composeRuntimeFilter(
				[plain],
				new Map([
					["village", "Kibera"],
					["=blank:village", "true"],
				]),
				PATIENT,
			),
		).toEqual(eq(property, literal("Kibera")));
	});

	it("gives a condition and a form the blank joined before the answer", () => {
		const both = new Map([
			["village", "Kibera"],
			["=blank:village", "true"],
		]);
		expect(
			withSearchInputExpressionValues([village], both).get("village"),
		).toBe("#,#Kibera");
		expect(
			searchInputInstanceValues(
				[village],
				new Map([["=blank:village", "true"]]),
			),
		).toEqual(new Map([["village", ""]]));
		expect(searchInputInstanceValues([village], both)).toEqual(
			new Map([["village", "#,#Kibera"]]),
		);
	});

	it("searches a date range or the blank together", () => {
		const visit = simpleSearchInputDef(
			testUuid("d"),
			"dob",
			"Born",
			"date-range",
			"dob",
			{ allowBlank: true },
		);
		const range = composeRuntimeFilter(
			[visit],
			new Map([
				["=from:dob", "2000-01-01"],
				["=to:dob", "2000-12-31"],
			]),
			PATIENT,
			CASE_TYPE_SCHEMAS,
		);
		expect(
			composeRuntimeFilter(
				[visit],
				new Map([
					["=from:dob", "2000-01-01"],
					["=to:dob", "2000-12-31"],
					["=blank:dob", "true"],
				]),
				PATIENT,
				CASE_TYPE_SCHEMAS,
			),
		).toEqual(or(isBlank(prop(PATIENT, "dob")), range));
	});
});
