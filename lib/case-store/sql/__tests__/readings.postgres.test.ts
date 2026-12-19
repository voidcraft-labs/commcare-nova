// What a case row stands for decides how its system dates read. Each test
// sets the session `TimeZone` apart from the viewer's zone, so neither can
// decide a result the other should.
import { sql } from "kysely";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	type CasePropertyDataType,
	type CaseType,
	calculatedColumn,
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
	eq,
	formatDate,
	formField,
	gt,
	gte,
	ifExpr,
	isIn,
	literal,
	multiSelectAll,
	multiSelectAny,
	or,
	prop,
	relationStep,
	selfPath,
	switchCase,
	switchExpr,
	term,
} from "@/lib/domain/expression/builders";
import { schemaForDataType } from "@/lib/domain/expression/jsonSchema";
import { openJdk17DoubleToString } from "@/lib/domain/expression/openJdk17DoubleString";
import type { RestoredColumnCountMatch } from "@/lib/domain/expression/ruleSets";
import {
	CASEDB_READING,
	type CaseReading,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import type { Expression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { calculatedDeviceText } from "@/lib/preview/engine/caseListFilterFields";
import { up as migrateSubmittedPropertyValues } from "../../migrations/20261210020000_submitted_property_values";
import { nativeSearchPropertyText } from "../../postgres/nativeSearchMatching";
import { PostgresCaseStore } from "../../postgres/store";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import {
	compileExpression,
	compileRecordColumnValue,
	type ExpressionCompileContext,
} from "../compileExpression";
import { compilePredicate } from "../compilePredicate";
import { restoredTypeRows } from "../compileRelationPath";
import { compileStoredText } from "../compileTerm";
import { expect, makeCaseRow, test } from "./setup";

const APP = "app-expression-compiler";
const PROJECT = "owner-expression-compiler";
const CHILD = "30000000-0000-0000-0000-000000000001";
const PARENT = "30000000-0000-0000-0000-000000000002";
const SECOND = "30000000-0000-0000-0000-000000000003";
const INSTANT = new Date("2026-09-30T06:57:00.123Z");
const SCHEMAS = new Map<string, CaseType>([
	[
		"visit",
		{
			name: "visit",
			parent_type: "household",
			properties: [
				{ name: "attempt_at", label: proseText("When"), data_type: "datetime" },
			],
		},
	],
	["household", { name: "household", properties: [] }],
]);

function context(
	db: ExpressionCompileContext["db"],
	zone: string,
	reading: CaseReading = "casedb",
): ExpressionCompileContext {
	return {
		reading,
		db,
		appId: APP,
		projectId: PROJECT,
		anchorAlias: "c",
		currentCaseType: "visit",
		caseTypeSchemas: SCHEMAS,
		bindings: { viewerTimeZone: zone },
		compilePredicate: (predicate, ctx) => compilePredicate(predicate, ctx),
	};
}

test("filters and displays the current case's child count before and after an unsynced change", async ({
	db,
}) => {
	const visit = (id: string) =>
		makeCaseRow({
			app_id: APP,
			project_id: PROJECT,
			case_type: "visit",
			case_id: id,
			owner_id: "owner",
		});
	await db
		.insertInto("cases")
		.values([
			visit("missing"),
			{ ...visit("no-owner"), owner_id: null },
			{ ...visit("blank"), properties: JSON.stringify({ phone: "" }) },
			{
				...visit("several"),
				external_id: "ext",
				location_id: "loc",
				properties: JSON.stringify({ userid: "owner", tags: ["a", "b"] }),
				saved_case_properties: JSON.stringify({ status: "ready" }),
			},
		])
		.execute();
	const store = new PostgresCaseStore({
		db,
		projectId: PROJECT,
		actorUserId: "actor",
		ownerId: "owner",
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	const children = count(term({ kind: "choice-row-node", detail: "children" }));
	const displayed = {
		uuid: testUuid("children"),
		expression: children,
		deviceText: true as const,
	};
	const phone = term(prop("visit", "phone"));
	const length: Expression = {
		kind: "call",
		fn: "string-length",
		args: [ifExpr(eq(term(literal(1)), literal(1)), phone, term(literal(2)))],
	};
	const lengthColumn = {
		uuid: testUuid("missing-phone-length"),
		expression: length,
		deviceText: true as const,
	};
	const lengthGuard = {
		uuid: testUuid("empty-phone"),
		expression: ifExpr(
			eq(length, literal(0)),
			term(literal("empty")),
			term(literal("set")),
		),
		deviceText: true as const,
	};
	const forced = {
		uuid: testUuid("after-phone"),
		expression: concat(
			{ kind: "call", fn: "string", args: [phone] },
			term(literal(":")),
			children,
		),
		deviceText: true as const,
	};
	const text = (value: Expression): Expression => ({
		kind: "call",
		fn: "string",
		args: [value],
	});
	const known = term(literal("known"));
	const slash = term(literal("/"));
	const skipped = {
		uuid: testUuid("skipped-phone"),
		expression: concat(
			coalesce(known, phone),
			slash,
			switchExpr(known, [switchCase(literal("other"), text(phone))], known),
			slash,
			{
				kind: "call",
				fn: "cond",
				args: [eq(known, literal("other")), text(phone), known],
			},
			slash,
			children,
		),
		deviceText: true as const,
	};
	// A scalar in a fallback is evaluated even when the first
	// argument wins. A bare path above stays lazy.
	const eager = {
		uuid: testUuid("eager-phone"),
		expression: concat(coalesce(known, text(phone)), slash, children),
		deviceText: true as const,
	};
	const nested = {
		uuid: testUuid("nested-phone"),
		expression: concat(
			coalesce(known, coalesce(phone, known)),
			slash,
			children,
		),
		deviceText: true as const,
	};
	const delayed = {
		uuid: testUuid("delayed-phone"),
		expression: concat(ifExpr(eq(known, known), phone, known), slash, children),
		deviceText: true as const,
	};
	const scalarChoice = {
		uuid: testUuid("scalar-phone"),
		expression: concat(
			text(
				ifExpr(
					eq(prop("visit", "case_name"), literal("Ada")),
					text(phone),
					phone,
				),
			),
			slash,
			children,
		),
		deviceText: true as const,
	};
	const expanded = {
		uuid: testUuid("expanded-phone"),
		expression: concat(
			{ kind: "call", fn: "join", args: [slash, phone] },
			slash,
			children,
		),
		deviceText: true as const,
	};
	const visitType: CaseType = {
		name: "visit",
		properties: [
			{ name: "phone", label: proseText("Phone"), data_type: "text" },
		],
	};
	const query = {
		appId: APP,
		caseType: "visit",
		caseTypeSchemas: new Map([[visitType.name, visitType]]),
		reading: CASEDB_READING,
		calculated: [
			displayed,
			forced,
			skipped,
			eager,
			nested,
			delayed,
			scalarChoice,
			expanded,
			lengthColumn,
			lengthGuard,
		],
	};
	const snapshot = await store.query(query);
	expect(
		snapshot.find((row) => row.case_id === "missing")?.calculated,
	).toMatchObject({
		[lengthColumn.uuid]: "0",
		[lengthGuard.uuid]: "empty",
	});
	const values = (rows: typeof snapshot) =>
		Object.fromEntries(
			rows.map((row) => [row.case_id, row.calculated[displayed.uuid]]),
		);
	expect(values(snapshot)).toEqual({
		missing: "6",
		"no-owner": "5",
		blank: "7",
		several: "10",
	});
	expect(
		Object.fromEntries(
			snapshot.map((row) => [row.case_id, row.calculated[forced.uuid]]),
		),
	).toEqual({ missing: ":7", "no-owner": ":6", blank: ":7", several: ":11" });
	expect(
		snapshot.find((row) => row.case_id === "missing")?.calculated,
	).toMatchObject({
		[skipped.uuid]: "known/known/known/6",
		[eager.uuid]: "known/7",
		[nested.uuid]: "known/7",
		[delayed.uuid]: "/6",
		[scalarChoice.uuid]: "/7",
		[expanded.uuid]: "/6",
	});
	// The second conjunct sees the empty child created by the first.
	const predicate = and(eq(phone, literal("")), gt(children, literal(6)));
	expect(values(await store.query({ ...query, predicate }))).toEqual({
		missing: "6",
		blank: "7",
		several: "10",
	});
	const patch = await store.readCaseDatabasePatch({
		appId: APP,
		caseIds: ["missing"],
	});
	const rows = await store.query({
		...query,
		restoreScope: { ownerIds: ["owner"] },
		deviceCasePatch: {
			...patch,
			rows: patch.rows.map((row) => ({
				...row,
				external_id: "",
				location_id: "",
				deviceEmptyLocationId: true as const,
				deviceEmptyExternalId: true as const,
			})),
		},
		predicate: gt(children, literal(7)),
		datumNodeTest: gt(children, literal(7)),
	});
	expect(values(rows)).toEqual({ missing: "8", several: "10" });
});

test("alternating reads and counts share the row without accumulating skipped branches or copying every prefix", async ({
	db,
}) => {
	const keys = Array.from({ length: 24 }, (_, i) => `answer_${i}`);
	const visit: CaseType = {
		name: "visit",
		properties: keys.map((name) => ({
			name,
			label: proseText(name),
			data_type: "text",
		})),
	};
	await db
		.insertInto("cases")
		.values(
			["left", "right"].map((case_name) =>
				makeCaseRow({
					app_id: APP,
					project_id: PROJECT,
					case_id: case_name,
					case_name,
					case_type: visit.name,
					properties: JSON.stringify({ [keys[0]]: "" }),
				}),
			),
		)
		.execute();
	const ctx = {
		...context(db, "UTC"),
		caseTypeSchemas: new Map([[visit.name, visit]]),
	};
	const forced = (name: string): Expression => ({
		kind: "call",
		fn: "string",
		args: [term(prop(visit.name, name))],
	});
	const size = () =>
		count(term({ kind: "choice-row-node", detail: "children" }));
	const branch = ifExpr(
		eq(prop(visit.name, "case_name"), literal("left")),
		concat(forced(keys[0]), size()),
		concat(forced(keys[1]), size()),
	);
	const query = (width: number) => {
		const series = concat(
			size(),
			...keys.slice(0, width).flatMap((name) => [forced(name), size()]),
		);
		return db
			.selectFrom("cases as c")
			.select([
				"c.case_id",
				compileExpression(series, ctx).as("counts"),
				compileExpression(branch, ctx).as("chosen"),
			])
			.orderBy("c.case_id");
	};
	const payload = (width: number) => {
		const compiled = query(width).compile();
		return compiled.sql.length + JSON.stringify(compiled.parameters).length;
	};
	expect(payload(24)).toBeLessThan(payload(8) * 4);
	const full = query(24);
	// A key can enter and leave the list once. The old growing arrays
	// repeated the first name at every subsequent count.
	const prefixes = full.compile().parameters.filter(Array.isArray);
	expect(
		prefixes.flat().filter((key) => key === keys[0]).length,
	).toBeLessThanOrEqual(4);
	const counts = `7${keys.map((_, i) => 7 + i).join("")}`;
	expect(await full.execute()).toEqual([
		{ case_id: "left", counts, chosen: "7" },
		{ case_id: "right", counts, chosen: "8" },
	]);
});

test("a saved ID lookup keeps the type guard in either predicate order", async ({
	db,
}) => {
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				app_id: APP,
				project_id: PROJECT,
				case_id: CHILD,
				case_type: "visit",
			}),
		)
		.execute();
	const read = (id: string, type: string, separate: boolean) => {
		const key = eq(literal(id), prop(type, "case_id"));
		const guard = eq(
			{ kind: "case-row-type" },
			{ kind: "case-type", caseType: type },
		);
		return compileExpression(
			{
				kind: "project",
				of: {
					kind: "cases",
					source: "casedb",
					where: separate ? [key, guard] : [and(guard, key)],
				},
				value: { kind: "restored-property", name: "case_id", attribute: true },
			},
			context(db, "UTC"),
		);
	};
	expect(
		await db
			.selectNoFrom([
				read(CHILD, "visit", true).as("separate"),
				read(CHILD, "visit", false).as("combined"),
				read(CHILD, "household", true).as("wrong_type"),
				read(PARENT, "visit", false).as("missing"),
			])
			.executeTakeFirstOrThrow(),
	).toEqual({
		separate: CHILD,
		combined: CHILD,
		wrong_type: null,
		missing: null,
	});
});

test("indexes and restores a legacy case with no status as open", async ({
	db,
}) => {
	await seed(db);
	for (const [caseId, status] of [
		[CHILD, null],
		[SECOND, "closed"],
	] as const)
		await db
			.updateTable("cases")
			.where("app_id", "=", APP)
			.where("case_id", "=", caseId)
			.set({ status })
			.execute();

	const status = term(prop("visit", "status"));
	const rows = await db
		.selectFrom("cases as c")
		.select([
			"c.case_id",
			nativeSearchPropertyText("@status").as("indexed"),
			compileExpression(status, context(db, "UTC", "search")).as("search"),
			compileExpression(status, context(db, "UTC", "results")).as("results"),
			compileExpression(status, context(db, "UTC", "casedb")).as("restored"),
		])
		.where("c.app_id", "=", APP)
		.where("c.case_type", "=", "visit")
		.orderBy("c.case_id")
		.execute();

	expect(rows).toEqual([
		{
			case_id: CHILD,
			indexed: "open",
			search: "open",
			results: "open",
			restored: "open",
		},
		{
			case_id: SECOND,
			indexed: "closed",
			search: "closed",
			results: "closed",
			restored: "closed",
		},
	]);
});

test("keeps the explicit offset in device reads and compares Time leaves as text", async ({
	db,
}) => {
	const bare = "10:00:00.000";
	const utc = `${bare}Z`;
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				app_id: APP,
				project_id: PROJECT,
				case_id: CHILD,
				case_type: "visit",
				properties: JSON.stringify({ wall: bare, explicit: utc, legacy: utc }),
				legacy_time_tags: JSON.stringify({ legacy: utc }),
			}),
		)
		.execute();
	const ctx = {
		...context(db, "Asia/Kolkata"),
		caseTypeSchemas: new Map([
			[
				"visit",
				{
					name: "visit",
					properties: ["wall", "explicit", "legacy"].map((name) => ({
						name,
						label: proseText(name),
						data_type: "time" as const,
					})),
				},
			],
		]),
	};
	const read = (property: string) => term(prop("visit", property));
	const short = term({ ...literal("10:00"), data_type: "time" });
	const result = await db
		.selectFrom("cases as c")
		.where("c.case_id", "=", CHILD)
		.select([
			compileExpression(read("explicit"), ctx).as("explicit"),
			compileExpression(read("legacy"), ctx).as("legacy"),
			sql<boolean>`${compilePredicate(eq(read("wall"), read("explicit")), ctx)}`.as(
				"utc_matches",
			),
			sql<boolean>`${compilePredicate(eq(read("wall"), read("legacy")), ctx)}`.as(
				"legacy_matches",
			),
			sql<boolean>`${compilePredicate(eq(read("wall"), short), ctx)}`.as(
				"literal_matches",
			),
			compileExpression(
				ifExpr(eq(read("wall"), read("legacy")), short, read("wall")),
				ctx,
			).as("literal_branch"),
		])
		.executeTakeFirstOrThrow();
	expect(result).toEqual({
		explicit: utc,
		legacy: bare,
		utc_matches: false,
		legacy_matches: true,
		literal_matches: false,
		literal_branch: "10:00",
	});
	for (const match of [
		{ kind: "text", value: bare },
		{ kind: "property", value: "wall" },
	] as const) {
		const matches = (property: string) =>
			restoredTypeRows(ctx, "visit", undefined, {
				property,
				comparison: "eq",
				match,
			})
				.select("restored_type_case.case_id")
				.execute();
		expect(await matches("legacy")).toEqual([{ case_id: CHILD }]);
		expect(await matches("explicit")).toEqual([]);
	}
});

test("reads retained choice, text, date and decimal values using the restored type", async ({
	db,
}) => {
	await db
		.insertInto("cases")
		.values([
			makeCaseRow({
				app_id: APP,
				project_id: PROJECT,
				case_id: CHILD,
				case_type: " visit ",
				properties: JSON.stringify({
					choices: " red blue ",
					former_choices: ["red", "blue"],
					seen_on: "unknown",
					date_copy: "unknown",
					choice_copy: ["red", "blue"],
					decimal_value: 1,
				}),
			}),
			makeCaseRow({
				app_id: APP,
				project_id: PROJECT,
				case_id: SECOND,
				case_type: "visit",
				properties: JSON.stringify({
					choices: ["red", "blue"],
					former_choices: "red blue",
					seen_on: "2024-02-29",
					date_copy: "2024-02-28",
					choice_copy: "blue red",
					decimal_value: "01",
				}),
			}),
		])
		.execute();
	const properties = [
		["choices", "multi_select"],
		["choice_copy", "multi_select"],
		["former_choices", "text"],
		["seen_on", "date"],
		["date_copy", "date"],
		["decimal_value", "decimal"],
	] as const;
	const ctx = {
		...context(db, "UTC"),
		caseTypeSchemas: new Map<string, CaseType>([
			[
				"visit",
				{
					name: "visit",
					properties: properties.map(([name, data_type]) => ({
						name,
						data_type,
						label: proseText(name),
					})),
				},
			],
		]),
	};
	const visibleCount = async (
		property: string,
		match: RestoredColumnCountMatch["match"],
	) =>
		restoredTypeRows(ctx, "visit", "restored_type_case", {
			property,
			comparison: "eq",
			match,
		})
			.select("restored_type_case.case_id")
			.orderBy("restored_type_case.case_id")
			.execute();
	const both = [{ case_id: CHILD }, { case_id: SECOND }];
	expect(
		await visibleCount("choices", { kind: "text", value: "red blue" }),
	).toEqual(both);
	expect(
		await visibleCount("choices", {
			kind: "property",
			value: "former_choices",
		}),
	).toEqual(both);
	expect(
		await visibleCount("decimal_value", { kind: "text", value: "1.0" }),
	).toEqual([{ case_id: CHILD }]);
	const formerChoices = prop("visit", "former_choices");
	const seenOn = prop("visit", "seen_on");
	const rows = await db
		.selectFrom("cases as c")
		.select([
			"c.case_id",
			compileExpression(term(formerChoices), ctx).as("former_choices"),
			sql`${compilePredicate(multiSelectAll(prop("visit", "choices"), literal("red"), literal("blue")), ctx)}`.as(
				"selected",
			),
			sql`(${compilePredicate(eq(seenOn, dateLiteral("2024-02-29")), ctx)}) is true`.as(
				"valid_date",
			),
			sql`${compilePredicate(eq(seenOn, prop("visit", "date_copy")), ctx)}`.as(
				"equal_dates",
			),
			sql`${compilePredicate(eq(prop("visit", "choices"), prop("visit", "choice_copy")), ctx)}`.as(
				"equal_choices",
			),
			compileStoredText(prop("visit", "decimal_value"), ctx).as(
				"decimal_spelling",
			),
		])
		.where("c.app_id", "=", APP)
		.orderBy("c.case_id")
		.execute();
	expect(rows).toEqual([
		{
			case_id: CHILD,
			former_choices: "red blue",
			selected: true,
			valid_date: false,
			equal_dates: true,
			equal_choices: true,
			decimal_spelling: "1.0",
		},
		{
			case_id: SECOND,
			former_choices: "red blue",
			selected: true,
			valid_date: true,
			equal_dates: false,
			equal_choices: false,
			decimal_spelling: "01",
		},
	]);
});

test("counts Search results against the displayed case's multiple choices", async ({
	db,
}) => {
	const visit = (case_id: string, tags: string[]) =>
		makeCaseRow({
			app_id: APP,
			project_id: PROJECT,
			case_type: "visit",
			case_id,
			properties: JSON.stringify({ tags }),
		});
	await db
		.insertInto("cases")
		.values([
			visit("first", ["red", "blue"]),
			visit("second", ["red"]),
			visit("third", ["red", "blue"]),
		])
		.execute();
	const store = new PostgresCaseStore({
		db,
		projectId: PROJECT,
		actorUserId: "actor",
		ownerId: "owner",
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	const tags = prop("visit", "tags");
	const displayed = { ...tags, listedCase: true } as const;
	const resultCount = (where: Expression) =>
		count({
			kind: "cases",
			source: "search-results",
			includeRelatedSearchRows: true,
			where: [where],
		});
	// [tags = current()/tags] compares each candidate with the displayed case.
	// [selected(current()/tags, 'blue')] keeps either the whole roster or none.
	const same = calculatedColumn(
		testUuid("same-tags"),
		"Same tags",
		resultCount(eq(tags, displayed)),
	);
	const blue = calculatedColumn(
		testUuid("listed-blue"),
		"Results when blue is selected",
		resultCount(multiSelectAny(displayed, literal("blue"))),
	);
	// The property projection has already joined the selected case's
	// tokens before the surrounding calculation reads the resulting text.
	const firstTags: Expression = {
		kind: "project",
		of: {
			kind: "cases",
			source: "search-results",
			where: [eq(prop("visit", "case_id"), literal("first"))],
		},
		value: tags,
	};
	const colors = calculatedColumn(
		testUuid("first-colors"),
		"First colors",
		concat(term(literal("Colors ")), firstTags),
	);
	const schema: CaseType = {
		name: "visit",
		properties: [
			{ name: "tags", label: proseText("Tags"), data_type: "multi_select" },
		],
	};
	const { rows } = await store.querySearchResults({
		appId: APP,
		caseType: schema.name,
		caseTypeSchemas: new Map([[schema.name, schema]]),
		reading: SEARCH_READING,
		searchPopulation: {
			heldBy: { ownerIds: ["owner"] },
			request: { maximum: 500 },
		},
		calculated: [same, blue, colors],
	});
	expect(
		Object.fromEntries(
			rows.map(({ case_id, calculated }) => [case_id, calculated]),
		),
	).toEqual({
		first: {
			[same.uuid]: "2",
			[blue.uuid]: "3",
			[colors.uuid]: "Colors red blue",
		},
		second: {
			[same.uuid]: "1",
			[blue.uuid]: "0",
			[colors.uuid]: "Colors red blue",
		},
		third: {
			[same.uuid]: "2",
			[blue.uuid]: "3",
			[colors.uuid]: "Colors red blue",
		},
	});
});

// A blank value of a selection prints as `selected(P, '')`, which Core holds
// where P is blank (`XPathSelectedFunc.multiSelected` tests whether
// `" " + P + " "` contains two spaces in a row), over a restored case and over
// a search result alike. The plausible failure: the blank value dropped, so
// `any` misses a blank selection and `all` keeps a case a device leaves out.
test("tests a blank value of a selection as Core's selected(P, '') does", async ({
	db,
}) => {
	await db
		.insertInto("cases")
		.values([
			makeCaseRow({
				app_id: APP,
				project_id: PROJECT,
				case_id: CHILD,
				case_type: "visit",
				properties: JSON.stringify({ choices: "" }),
			}),
			makeCaseRow({
				app_id: APP,
				project_id: PROJECT,
				case_id: SECOND,
				case_type: "visit",
				properties: JSON.stringify({ choices: ["red"] }),
			}),
		])
		.execute();
	const choices = prop("visit", "choices");
	for (const reading of ["casedb", "results"] as const) {
		const ctx = {
			...context(db, "UTC", reading),
			caseTypeSchemas: new Map<string, CaseType>([
				[
					"visit",
					{
						name: "visit",
						properties: [
							{
								name: "choices",
								data_type: "multi_select",
								label: proseText("choices"),
							},
						],
					},
				],
			]),
		};
		const rows = await db
			.selectFrom("cases as c")
			.select([
				"c.case_id",
				sql`${compilePredicate(multiSelectAny(choices, literal("green"), literal(null)), ctx)}`.as(
					"any_or_blank",
				),
				sql`${compilePredicate(multiSelectAll(choices, literal("red"), literal(null)), ctx)}`.as(
					"all_and_blank",
				),
			])
			.where("c.app_id", "=", APP)
			.orderBy("c.case_id")
			.execute();
		expect(rows, reading).toEqual([
			{ case_id: CHILD, any_or_blank: true, all_and_blank: false },
			{ case_id: SECOND, any_or_blank: false, all_and_blank: false },
		]);
	}
});

async function seed(db: ExpressionCompileContext["db"]) {
	await db
		.insertInto("cases")
		.values([
			makeCaseRow({
				case_id: CHILD,
				case_type: "visit",
				case_name: "A",
				app_id: APP,
				project_id: PROJECT,
				opened_on: INSTANT,
				modified_on: INSTANT,
				properties: JSON.stringify({
					attempt_at: "2026-09-29T23:57:00.123-07:00",
				}),
			}),
			makeCaseRow({
				case_id: SECOND,
				case_type: "visit",
				case_name: "B",
				app_id: APP,
				project_id: PROJECT,
				opened_on: new Date("2026-09-30T06:30:00.123Z"),
				modified_on: INSTANT,
			}),
			makeCaseRow({
				case_id: PARENT,
				case_type: "household",
				app_id: APP,
				project_id: PROJECT,
				opened_on: INSTANT,
				modified_on: INSTANT,
			}),
		])
		.execute();
	await db
		.insertInto("case_indices")
		.values(
			[CHILD, SECOND].map((case_id) => ({
				case_id,
				ancestor_id: PARENT,
				target_case_type: "household",
				identifier: "parent",
				relationship: "child" as const,
				depth: 1,
			})),
		)
		.execute();
}

test("a case selected by ID exposes literal children and metadata attributes on the selected row", async ({
	db,
}) => {
	await seed(db);
	await db
		.updateTable("cases")
		.where("case_id", "=", PARENT)
		.set({
			case_name: "Other household",
			owner_id: "real-owner",
			external_id: "external-7",
			opened_on: INSTANT,
			modified_on: INSTANT,
			properties: JSON.stringify({
				owner_id: "business-owner",
				name: "business-name",
				current_status: "legacy-state",
				category: "current-category",
				patient_type: "old-category",
				score: "007",
			}),
		})
		.execute();
	const ctx = context(db, "America/Los_Angeles");
	const read = (name: string, attribute = false) =>
		compileExpression(
			{
				kind: "project",
				of: {
					kind: "cases",
					source: "casedb",
					where: [
						eq(
							term({ kind: "prop", property: "case_id" }),
							name === "score"
								? {
										kind: "concat",
										parts: [
											term(literal(PARENT.slice(0, -1))),
											term(literal(PARENT.slice(-1))),
										],
									}
								: literal(PARENT),
						),
					],
				},
				value: {
					kind: "restored-property",
					name,
					...(attribute && { attribute: true }),
				},
			},
			ctx,
		);
	const leaves: readonly (readonly [string, boolean, string])[] = [
		["case_name", false, "Other household"],
		["name", false, "business-name"],
		["case_type", true, "household"],
		["owner_id", true, "real-owner"],
		["owner_id", false, "business-owner"],
		["external_id", true, "external-7"],
		["external_id", false, "external-7"],
		["category", true, "current-category"],
		["state", true, "legacy-state"],
		// These are restored UTC days, including through a calculated case ID.
		["date_opened", false, "2026-09-30"],
		["last_modified", false, "2026-09-30"],
		["score", false, "007"],
	];
	const result = await db
		.selectFrom("cases as c")
		.where("c.case_id", "=", CHILD)
		.select(
			leaves.map(([name, attribute], index) =>
				sql<string>`(${read(name, attribute)})::text`.as(`leaf${index}`),
			),
		)
		.executeTakeFirstOrThrow();
	expect(result).toEqual(
		Object.fromEntries(
			leaves.map(([, , expected], index) => [`leaf${index}`, expected]),
		),
	);
});

test("renders binary64 at the same boundaries as the device number printer", async ({
	db,
}) => {
	const values = [
		0,
		1,
		-7,
		0.001,
		0.0001,
		1e7,
		1e23,
		Number.MIN_VALUE,
		Number.MAX_VALUE,
		Math.PI,
		1.0000000000000002,
	];
	for (let power = -1074; power <= 1023; power += 13) {
		values.push(2 ** power, -(1.375 * 2 ** power));
	}
	const rows = await sql<{
		text: string;
	}>`select public.nova_device_decimal_text(v) as text from unnest(${values}::float8[]) with ordinality as numbers(v,n) order by n`.execute(
		db,
	);
	expect(rows.rows.map((row) => row.text)).toEqual(
		values.map(openJdk17DoubleToString),
	);
});

test("rounds retained fractional seconds before truncating milliseconds", async ({
	db,
}) => {
	const values = [
		["2024-01-02T01:00:00.00099999999999999999", "001"],
		["2024-01-02T01:00:00.00099999999999999", "000"],
	] as const;
	const ctx = context(db, "UTC");
	for (const [value, expected] of values) {
		const formatted = compileExpression(
			formatDate(dateCoerce(term(literal(value))), "%3"),
			ctx,
		);
		const result = await db
			.selectNoFrom(formatted.as("millisecond"))
			.executeTakeFirstOrThrow();
		expect(result.millisecond).toBe(expected);
	}
});

for (const [zone, retained, expected, clock] of [
	["America/Los_Angeles", "2024-01-02T01:00:00Z", "2024-01-02", "17:00:00"],
	["Pacific/Kiritimati", "2024-01-02T23:45:00-11:00", "2024-01-02", "00:45:00"],
	["UTC", "٢٠٢٤-٠٢-٢٩T7:8:9.25suffix", "2024-02-29", "07:08:09"],
	["UTC", "2024-01-02T15:45:00Z", "2024-01-02", "15:45:00"],
	["UTC", "1582-10-08", "1582-10-18", "00:00:00"],
	["Pacific/Apia", "2011-12-30", "2011-12-31", "00:00:00"],
	["Pacific/Apia", "2011-12-30T12:00:00", "2011-12-31", "12:00:00"],
	["UTC", "", null, null],
] as const) {
	test(`reads a retained calendar date and clock in ${zone} from ${JSON.stringify(retained)}`, async ({
		db,
	}) => {
		await db
			.insertInto("cases")
			.values(
				makeCaseRow({
					case_id: CHILD,
					case_type: "visit",
					app_id: APP,
					project_id: PROJECT,
					properties: JSON.stringify({ retained }),
				}),
			)
			.execute();
		for (const dataType of ["decimal", "text"] as const) {
			const ctx: ExpressionCompileContext = {
				...context(db, zone),
				caseTypeSchemas: new Map([
					[
						"visit",
						{
							name: "visit",
							properties: [
								{
									name: "retained",
									label: proseText("Retained"),
									data_type: dataType,
								},
							],
						},
					],
				]),
			};
			const expression = dateCoerce(term(prop("visit", "retained")));
			const date = compileExpression(expression, ctx);
			const formatted = compileExpression(
				formatDate(
					ifExpr(
						eq(term(literal(1)), term(literal(1))),
						expression,
						term(literal("2026-01-01")),
					),
					"%H:%M:%S",
				),
				ctx,
			);
			const result = await db
				.selectFrom("cases as c")
				.where("c.case_id", "=", CHILD)
				.select([
					sql<string | null>`(${date})::text`.as("date"),
					formatted.as("clock"),
				])
				.executeTakeFirstOrThrow();
			expect(result).toEqual({ date: expected, clock });
		}
	});
}

for (const retained of [
	"tomorrow",
	"2023-02-29",
	"2024-01-02T",
	"2024-01-02T25:00Z",
	"2024-01-02T01:00:١",
	"2024-01-02T01:00:59.999999999999999",
]) {
	test(`refuses retained date text Core cannot convert (${retained})`, async ({
		db,
	}) => {
		await expect(
			sql`select public.nova_device_date_text(${retained})`.execute(db),
		).rejects.toMatchObject({ code: "22007" });
	});
}

test("a restored calendar year keeps its digits without a session date guess", async ({
	db,
}) => {
	const caseType: CaseType = {
		name: "visit",
		properties: [
			{ name: "observed", label: proseText("Observed"), data_type: "date" },
		],
	};
	for (const reading of ["casedb", "results", "search"] as const) {
		const value = compileExpression(term(prop("visit", "observed")), {
			...context(db, "UTC", reading),
			devicePropertyTypes: { visit: { observed: "date" } },
			caseTypeSchemas: new Map([["visit", caseType]]),
		});
		const rows = await sql`select (${value})::text as day
			from unnest(array['21-06-15','0021-06-15','10000-01-01','21-02-29','12-31-23'])
				with ordinality raw(v, n)
			cross join lateral jsonb_populate_record(null::cases, jsonb_build_object(
				'case_type', 'visit', 'properties', jsonb_build_object('observed', raw.v))) c
			order by raw.n`.execute(db);
		expect(rows.rows, reading).toEqual([
			{ day: reading === "search" ? null : "0021-06-15" },
			{ day: "0021-06-15" },
			{ day: reading === "search" ? null : "10000-01-01" },
			{ day: null },
			{ day: null },
		]);
	}
});

test("a restored date keeps its original year in text and equality", async ({
	db,
}) => {
	const caseType: CaseType = {
		name: "visit",
		properties: [
			{ name: "observed", label: proseText("Observed"), data_type: "date" },
		],
	};
	const observed = term(prop("visit", "observed"));
	const selected = coalesce(observed, term(dateLiteral("2000-01-01")));
	const calculated = dateCoerce(term(literal("0021-06-15")));
	// XPathEqExpr.testEquality compares these as strings. Only the
	// calculated Date gets its year from DateUtils.formatDate.
	for (const reading of ["casedb", "results"] as const) {
		const ctx: ExpressionCompileContext = {
			...context(db, "UTC", reading),
			devicePropertyTypes: { visit: { observed: "date" } },
			caseTypeSchemas: new Map([["visit", caseType]]),
		};
		const shown = concat(observed, term(literal("/")), selected);
		const rows = await sql`select
			${compileExpression(shown, ctx)} as shown,
			${compilePredicate(eq(observed, calculated), ctx)} as direct,
			${compilePredicate(eq(selected, calculated), ctx)} as selected
			from unnest(array['21-06-15','0021-06-15']) with ordinality raw(v, n)
			cross join lateral jsonb_populate_record(null::cases, jsonb_build_object(
				'case_type', 'visit', 'properties', jsonb_build_object('observed', raw.v))) c
			order by raw.n`.execute(db);
		expect(rows.rows, reading).toEqual([
			{ shown: "21-06-15/21-06-15", direct: true, selected: true },
			{ shown: "0021-06-15/0021-06-15", direct: false, selected: false },
		]);
	}
});

test("a case day matches a quoted year by spelling and keeps it in a calculated column", async ({
	db,
}) => {
	const caseType: CaseType = {
		name: "visit",
		properties: ["observed", "expected"].map((name) => ({
			name,
			label: proseText(name),
			data_type: "date",
		})),
	};
	const observed = term(prop("visit", "observed"));
	const quoted = dateLiteral("0021-06-15");
	const selected = coalesce(observed, term(dateLiteral("2000-01-01")));
	const match = switchExpr(
		selected,
		[switchCase(quoted, term(literal("padded")))],
		term(literal("other")),
	);
	for (const reading of ["casedb", "results"] as const) {
		const ctx: ExpressionCompileContext = {
			...context(db, "UTC", reading),
			devicePropertyTypes: { visit: { observed: "date", expected: "date" } },
			caseTypeSchemas: new Map([["visit", caseType]]),
		};
		const rows = await sql<{
			column_value: Parameters<typeof calculatedDeviceText>[0];
			direct: boolean;
			selected: boolean;
			paired: boolean;
			member: boolean;
			branch: string;
		}>`select
			${compileRecordColumnValue(selected, ctx)} as column_value,
			${compilePredicate(eq(observed, quoted), ctx)} as direct,
			${compilePredicate(eq(selected, quoted), ctx)} as selected,
			${compilePredicate(eq(observed, prop("visit", "expected")), ctx)} as paired,
			${compilePredicate(isIn(selected, quoted, dateLiteral("2000-01-01")), ctx)} as member,
			${compileExpression(match, ctx)} as branch
			from unnest(array['21-06-15','0021-06-15']) with ordinality raw(v, n)
			cross join lateral jsonb_populate_record(null::cases, jsonb_build_object(
				'case_type', 'visit', 'properties', jsonb_build_object('observed', raw.v, 'expected', '0021-06-15'))) c
			order by raw.n`.execute(db);
		expect(
			rows.rows.map(({ column_value, ...rest }) => ({
				...rest,
				shown: calculatedDeviceText(column_value, "date"),
			})),
			reading,
		).toEqual([
			{
				shown: "21-06-15",
				direct: false,
				selected: false,
				paired: false,
				member: false,
				branch: "other",
			},
			{
				shown: "0021-06-15",
				direct: true,
				selected: true,
				paired: true,
				member: true,
				branch: "padded",
			},
		]);
	}
});

test("a calculated form day compares with the case as written and still supports arithmetic", async ({
	db,
}) => {
	const id = testUuid("calculated-visit-day");
	const field = term(formField(id));
	const original = term({ ...formField(id), spelling: "current" });
	const observed = term(prop("visit", "observed"));
	const selected = coalesce(field, term(dateLiteral("1999-06-15")));
	const ctx: ExpressionCompileContext = {
		...context(db, "UTC"),
		formFieldCalculations: new Map([
			[id, dateCoerce(term(literal("0021-06-15")))],
		]),
		formFieldHeld: new Map([[id, "date"]]),
		originFormFieldHeld: new Map([[id, "date"]]),
		formFieldTypes: new Map([[id, "date"]]),
		bindings: {
			viewerTimeZone: "UTC",
			formFields: new Map([[id, "21-06-15"]]),
			originFormFields: new Map([[id, "22-06-15"]]),
			calculatedFieldClasses: new Map([[id, "date"]]),
		},
		devicePropertyTypes: { visit: { observed: "date" } },
		caseTypeSchemas: new Map([
			[
				"visit",
				{
					name: "visit",
					properties: [
						{
							name: "observed",
							label: proseText("Observed"),
							data_type: "date",
						},
					],
				},
			],
		]),
	};
	const label = concat(selected, term(literal("/")), original);
	const tomorrow = formatDate(
		dateAdd(field, "days", term(literal(1))),
		"%Y-%m-%d",
	);
	const rows = await sql`select
		${compilePredicate(eq(observed, field), ctx)} as direct,
		${compilePredicate(eq(selected, observed), ctx)} as selected,
		${compilePredicate(eq(observed, original), ctx)} as original,
		${compilePredicate(eq(field, dateLiteral("0021-06-15")), ctx)} as padded,
		${compileExpression(label, ctx)} as shown,
		${compileExpression(tomorrow, ctx)} as tomorrow,
		(${compileExpression(dateCoerce(field), ctx)})::text as typed
		from jsonb_populate_record(null::cases, jsonb_build_object(
			'case_type', 'visit', 'properties', jsonb_build_object('observed', '21-06-15'))) c`.execute(
		db,
	);
	expect(rows.rows).toEqual([
		{
			direct: true,
			selected: true,
			original: false,
			padded: false,
			shown: "21-06-15/22-06-15",
			tomorrow: "0021-06-16",
			typed: "0021-06-15",
		},
	]);
});

test("reads the opaque case-id by its runtime value and keeps the restored owner distinct from Search", async ({
	db,
}) => {
	const caseId = " record-7 ";
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				case_id: caseId,
				app_id: APP,
				project_id: PROJECT,
				case_type: "visit",
				owner_id: null,
				modified_by: "former",
				properties: JSON.stringify({ "case-id": 7, userid: " device-owner " }),
			}),
		)
		.execute();
	const read = async (
		reading: CaseReading,
		field: string,
		dataType: CasePropertyDataType = "text",
		decimalSource: "authored" | "stored" | "opening" = "authored",
	) => {
		const ctx = context(db, "UTC", reading);
		const value = compileExpression(term(prop("visit", field)), {
			...ctx,
			...(decimalSource === "opening" && {
				devicePropertyTypes: { visit: { userid: "decimal" } },
			}),
			caseTypeSchemas: new Map([
				[
					"visit",
					{
						name: "visit",
						properties: [
							{ name: "case-id", label: proseText("ID"), data_type: dataType },
							...(decimalSource === "authored"
								? [
										{
											name: "userid",
											label: proseText("User"),
											data_type: "decimal" as const,
										},
									]
								: []),
						],
					},
				],
			]),
		});
		const row = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", caseId)
			.select(value.as("value"))
			.executeTakeFirstOrThrow();
		return row.value;
	};
	expect(await read("casedb", "case-id")).toBe(caseId);
	expect(await read("results", "case-id")).toBe("7");
	for (const type of ["int", "decimal", "date", "datetime"] as const)
		expect(await read("casedb", "case-id", type)).toBeNull();
	expect(await read("casedb", "case-id", "time")).toBe(caseId);
	expect(await read("casedb", "case-id", "multi_select")).toEqual([
		"",
		"record-7",
		"",
	]);
	expect(await read("casedb", "owner_id")).toBe("device-owner");
	expect(await read("results", "owner_id")).toBe("former");
	expect(await read("search", "owner_id")).toBeNull();
	await db
		.updateTable("cases")
		.where("case_id", "=", caseId)
		.set({ properties: JSON.stringify({ userid: 7 }) })
		.execute();
	expect(await read("casedb", "owner_id")).toBe("7.0");
	expect(await read("results", "owner_id")).toBe("former");
	await db
		.insertInto("case_type_schemas")
		.values({
			app_id: APP,
			case_type: "visit",
			schema: JSON.stringify({
				type: "object",
				additionalProperties: false,
				properties: { userid: { type: "number" } },
			}),
			linked_properties: ["userid"],
		})
		.execute();
	expect(await read("casedb", "owner_id", "text", "stored")).toBe("7.0");
	await migrateSubmittedPropertyValues(db);
	expect(await read("casedb", "owner_id", "text", "stored")).toBe("7.0");
	await db
		.updateTable("case_type_schemas")
		.where("app_id", "=", APP)
		.where("case_type", "=", "visit")
		.set({
			schema: JSON.stringify({
				type: "object",
				additionalProperties: false,
				properties: { userid: schemaForDataType("int") },
			}),
		})
		.execute();
	expect(await read("casedb", "owner_id", "text", "authored")).toBe("7");
	await db
		.deleteFrom("case_type_schemas")
		.where("app_id", "=", APP)
		.where("case_type", "=", "visit")
		.execute();
	expect(await read("casedb", "owner_id", "text", "opening")).toBe("7.0");
});

test("reads retained values while a Decimal declaration becomes Whole number", async ({
	db,
}) => {
	await seed(db);
	await db
		.insertInto("case_type_schemas")
		.values({
			app_id: APP,
			case_type: "visit",
			schema: JSON.stringify({
				type: "object",
				properties: { score: { type: "number" } },
			}),
			linked_properties: ["score"],
		})
		.execute();
	const ctx = {
		...context(db, "UTC"),
		caseTypeSchemas: new Map<string, CaseType>([
			[
				"visit",
				{
					name: "visit",
					properties: [
						{ name: "score", label: proseText("Score"), data_type: "int" },
					],
				},
			],
		]),
	};
	const scoreProperty = prop("visit", "score");
	const scoreReference = term(scoreProperty);
	const value = compileExpression(scoreReference, ctx);
	const direct = compilePredicate(gt(scoreReference, literal(7)), ctx);
	const afterChoice = compilePredicate(
		gt(coalesce(scoreReference, term(literal(0))), literal(7)),
		ctx,
	);
	for (const [score, expected] of [
		[7, 7],
		["7.0", 7],
		["007", 7],
		["7.5", 7.5],
		["7.000000000000001", 7.000000000000001],
		["7.000000000000000001", 7],
		["blue", null],
		["2147483648", 2147483648],
		[10_000_000, null],
		["1.0E7", null],
	] as const) {
		await db
			.updateTable("cases")
			.set({ properties: JSON.stringify({ score }) })
			.where("case_id", "=", CHILD)
			.execute();
		expect(
			await db
				.selectFrom("cases as c")
				.where("c.case_id", "=", CHILD)
				.select([
					value.as("value"),
					sql<boolean>`${direct}`.as("direct"),
					sql<boolean>`${afterChoice}`.as("afterChoice"),
				])
				.executeTakeFirstOrThrow(),
			JSON.stringify(score),
		).toEqual({
			value: expected,
			direct: expected === null ? null : expected > 7,
			afterChoice: expected === null ? null : expected > 7,
		});
	}
});

test("compares restored numeric leaves by text until the XPath operator requests a number", async ({
	db,
}) => {
	await seed(db);
	await db
		.updateTable("cases")
		.set({
			properties: JSON.stringify({
				small: "1.0E-4",
				submitted: "7",
				legacy: 7,
			}),
		})
		.where("case_id", "=", CHILD)
		.execute();
	await db
		.updateTable("cases")
		.set({
			properties: JSON.stringify({
				small: "0.0001",
				submitted: "7",
				legacy: "7",
			}),
		})
		.where("case_id", "=", SECOND)
		.execute();
	const caseTypeSchemas = new Map<string, CaseType>([
		[
			"visit",
			{
				name: "visit",
				properties: ["small", "submitted", "legacy"].map((name) => ({
					name,
					label: proseText(name),
					data_type: "decimal",
				})),
			},
		],
	]);
	const ids = async (
		predicate: Parameters<typeof compilePredicate>[0],
		reading: CaseReading,
	) => {
		const compiled = compilePredicate(predicate, {
			...context(db, "UTC", reading),
			caseTypeSchemas,
		});
		const rows = await db
			.selectFrom("cases as c")
			.select("case_id")
			.where("case_type", "=", "visit")
			.where(compiled)
			.orderBy("case_id")
			.execute();
		return rows.map(({ case_id }) => case_id);
	};
	const small = prop("visit", "small");
	const submitted = prop("visit", "submitted");
	const legacy = prop("visit", "legacy");
	expect(await ids(gt(small, literal(0)), "casedb")).toEqual([SECOND]);
	expect(await ids(gt(small, literal(0)), "search")).toEqual([CHILD, SECOND]);
	expect(await ids(eq(submitted, legacy), "casedb")).toEqual([SECOND]);
	expect(await ids(eq(legacy, literal(7)), "casedb")).toEqual([CHILD, SECOND]);
});

function hasFractionalDay(value: Expression) {
	return gt(
		{ kind: "call", fn: "abs", args: [value] },
		{ kind: "call", fn: "floor", args: [value] },
	);
}

test("date reads milliseconds from a saved clock while ordering keeps microseconds", async ({
	db,
}) => {
	const ctx = context(db, "UTC");
	const stamp = term(prop("visit", "attempt_at"));
	const fractional = hasFractionalDay(dateCoerce(stamp));
	const later = gt(stamp, datetimeLiteral("2026-01-15T00:00:00Z"));
	for (const fraction of ["000000", "000999", "001000"]) {
		const row = {
			case_id: CHILD,
			case_type: "visit",
			properties: { attempt_at: `2026-01-15T00:00:00.${fraction}Z` },
		};
		const result =
			await sql`select ${compilePredicate(fractional, ctx)} as fractional,
				${compilePredicate(later, ctx)} as later
			from jsonb_populate_record(null::cases, ${JSON.stringify(row)}::jsonb) as c`.execute(
				db,
			);
		expect(result.rows, fraction).toEqual([
			{
				fractional: fraction === "001000",
				later: fraction !== "000000",
			},
		]);
	}
});

test("each reading gives the system dates the class its runtime holds them in, and closed_on only to search", async ({
	db,
	pgClient,
}) => {
	const caseId = testUuid("reading-row");
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				case_id: caseId,
				case_type: "visit",
				app_id: APP,
				project_id: PROJECT,
				opened_on: new Date("2026-01-02T03:00:00Z"),
				modified_on: new Date("2026-01-02T03:00:00Z"),
				closed_on: new Date("2026-01-03T10:00:00Z"),
			}),
		)
		.execute();
	await pgClient.query("SET LOCAL TIME ZONE 'Asia/Kolkata'");
	const opened = term(prop("visit", "date_opened"));
	const modified = term(prop("visit", "last_modified"));
	const read = async (reading: CaseReading) => {
		const ctx = context(db, "America/New_York", reading);
		const openedSql = compileExpression(opened, ctx);
		const modifiedSql = compileExpression(modified, ctx);
		return db
			.selectFrom("cases as c")
			.where("c.case_id", "=", caseId)
			.select([
				sql<string>`${openedSql}::text`.as("opened"),
				sql<string>`pg_typeof(${openedSql})::text`.as("openedType"),
				sql<string>`pg_typeof(${modifiedSql})::text`.as("modifiedType"),
			])
			.executeTakeFirstOrThrow();
	};
	// The restored date_opened has the calendar day written by HQ, even
	// when the original instant was on the previous day in New York.
	expect(await read("casedb")).toEqual({
		opened: "2026-01-02",
		openedType: "date",
		modifiedType: "date",
	});
	// The restored last change reads as the day HQ's `date_modified` text
	// carries, 2 January, though its instant is 22:00 on 1 January in New
	// York: Core's `DateUtils.parseDateTime` keeps the text's date fields and
	// moves only the clock into the device's zone, so casedb's `DateData`
	// rounds to the UTC day (native: `RestoredCaseDayRuntimeTest`).
	const casedbModified = compileExpression(
		modified,
		context(db, "America/New_York", "casedb"),
	);
	expect(
		await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", caseId)
			.select(sql<string>`${casedbModified}::text`.as("modified"))
			.executeTakeFirstOrThrow(),
	).toEqual({ modified: "2026-01-02" });
	// Web Apps reads a New York calendar day with a UTC JVM. A bare
	// nodeset takes the whole-day path. An unpacked Date can carry 05:00
	// in the runtime zone even though the worker sees midnight.
	const worker = context(db, "America/New_York");
	worker.bindings.dayNumberEpoch = "utc";
	const fractional = (value: Expression, ctx = worker) =>
		sql<boolean>`${compilePredicate(hasFractionalDay(value), ctx)}`;
	// Only non-final candidates are unpacked, including a path returned
	// by if(). The same properties in a Search result are text.
	const nested = ifExpr(eq(opened, modified), modified, opened);
	const results = context(db, "America/New_York", "results");
	results.bindings.dayNumberEpoch = "utc";
	const wholeDay = (epoch: "utc" | "device-zone") => {
		const ctx = context(db, "Pacific/Auckland");
		ctx.bindings.dayNumberEpoch = epoch;
		return compileExpression(
			{ kind: "call", fn: "floor", args: [opened] },
			ctx,
		);
	};
	const drawn = ifExpr(
		gt(literal(1), { kind: "call", fn: "random", args: [] }),
		modified,
		opened,
	);
	const pick = switchExpr(
		drawn,
		[
			switchCase(dateLiteral("2026-01-01"), term(literal("early"))),
			switchCase(dateLiteral("2026-01-02"), term(literal("same"))),
		],
		term(literal("other")),
	);
	expect(
		await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", caseId)
			.select([
				sql<boolean>`${compilePredicate(gte(drawn, opened), worker)}`.as(
					"atOrAfter",
				),
				sql<boolean>`${compilePredicate(gt(drawn, opened), worker)}`.as(
					"later",
				),
				compileExpression(pick, worker).as("picked"),
				fractional(opened).as("path"),
				fractional(dateCoerce(opened)).as("date"),
				fractional(coalesce(opened, modified)).as("selected"),
				fractional(coalesce(term(literal("")), opened)).as("fallback"),
				fractional(coalesce(nested, opened)).as("nested"),
				fractional(coalesce(opened, modified), results).as("results"),
				wholeDay("utc").as("web"),
				wholeDay("device-zone").as("android"),
			])
			.executeTakeFirstOrThrow(),
	).toEqual({
		atOrAfter: true,
		later: false,
		picked: "same",
		path: false,
		date: true,
		selected: true,
		fallback: false,
		nested: true,
		results: false,
		web: 20454,
		android: 20455,
	});
	// HQ's results instance writes `date_opened` as the UTC day and
	// `last_modified` as its instant text.
	expect(await read("results")).toEqual({
		opened: "2026-01-02",
		openedType: "date",
		modifiedType: "timestamp with time zone",
	});
	// HQ's search compares both as instants.
	expect((await read("search")).openedType).toBe("timestamp with time zone");
	expect((await read("search")).modifiedType).toBe("timestamp with time zone");

	// Against an instant, a casedb day is its midnight in the viewer's zone:
	// 2 January 00:00 in New York is 05:00 UTC.
	const viewerMidnight = term(datetimeLiteral("2026-01-02T05:00:00Z"));
	const verdicts = await db
		.selectFrom("cases as c")
		.where("c.case_id", "=", caseId)
		.select([
			sql<boolean>`${compilePredicate(
				gte(opened, viewerMidnight),
				context(db, "America/New_York"),
			)}`.as("atOrAfter"),
			sql<boolean>`${compilePredicate(
				gt(opened, viewerMidnight),
				context(db, "America/New_York"),
			)}`.as("after"),
			sql<boolean>`${compilePredicate(
				gt(opened, viewerMidnight),
				context(db, "America/New_York", "search"),
			)}`.as("instantAfter"),
		])
		.executeTakeFirstOrThrow();
	expect(verdicts).toEqual({
		atOrAfter: true,
		after: false,
		instantAfter: false,
	});

	const closed = term(prop("visit", "closed_on"));
	const closedRow = await db
		.selectFrom("cases as c")
		.where("c.case_id", "=", caseId)
		.select(
			compileExpression(closed, context(db, "America/New_York", "search")).as(
				"closed",
			),
		)
		.executeTakeFirstOrThrow();
	expect(closedRow.closed).toEqual(new Date("2026-01-03T10:00:00Z"));
	for (const reading of ["casedb", "results"] as const)
		expect(() =>
			compileExpression(closed, context(db, "America/New_York", reading)),
		).toThrow(/Internal bug: .*`closed_on` reached the `.*` reading/);
});

test("casedb calculations read calendar metadata through self, parent and nested predicates while custom datetimes and search reads keep their clock", async ({
	db,
	pgClient,
}) => {
	await seed(db);
	// SQL session timezone must never decide the worker's calendar date.
	await pgClient.query("SET LOCAL TIME ZONE 'Asia/Kolkata'");
	for (const [zone, rawClock] of [
		["America/Los_Angeles", "2026-09-29 23:57"],
		["UTC", "2026-09-30 06:57"],
	]) {
		const ctx = context(db, zone);
		const opened = term(prop("visit", "date_opened"));
		const parent = term(
			prop(
				"visit",
				"last_modified",
				ancestorPath(relationStep("parent", "household")),
			),
		);
		const inCalendarDay = eq(
			formatDate(opened, "%Y-%m-%d %H:%M"),
			term(literal("2026-09-30 00:00")),
		);
		const columns = {
			opened: formatDate(opened, "%Y-%m-%d %H:%M"),
			parent: formatDate(parent, "%Y-%m-%d %H:%M"),
			branch: ifExpr(
				inCalendarDay,
				formatDate(parent, "%Y-%m-%d"),
				term(literal("wrong day")),
			),
			count: arith("+", count(selfPath(), inCalendarDay), term(literal(1))),
			tomorrow: formatDate(
				dateAdd(opened, "days", term(literal(1))),
				"%Y-%m-%d %H:%M",
			),
			custom: formatDate(term(prop("visit", "attempt_at")), "%Y-%m-%d %H:%M"),
		};
		const row = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", CHILD)
			.select([
				...Object.entries(columns).map(([name, expression]) =>
					compileExpression(expression, ctx).as(name),
				),
				compileExpression(
					formatDate(opened, "%Y-%m-%d %H:%M"),
					context(db, zone, "search"),
				).as("stored"),
				sql<string>`pg_typeof(${compileExpression(opened, ctx)})::text`.as(
					"type",
				),
			])
			.executeTakeFirstOrThrow();
		expect(row.opened).toBe("2026-09-30 00:00");
		expect(row.parent).toBe("2026-09-30 00:00");
		expect(row.branch).toBe("2026-09-30");
		expect(Number(row.count)).toBe(2);
		expect(row.tomorrow).toBe("2026-10-01 00:00");
		expect(row.custom).toBe(rawClock);
		expect(row.stored).toBe(rawClock);
		expect(row.type).toBe("date");
	}
});

async function expectCaseCalculationFailure(
	expression: Expression,
	ctx: ExpressionCompileContext,
	code: string,
) {
	const { db } = ctx;
	await sql`savepoint case_calculation_failure`.execute(db);
	try {
		await expect(
			db
				.selectNoFrom(compileExpression(expression, ctx).as("calculation"))
				.execute(),
		).rejects.toMatchObject({ code });
	} finally {
		await sql`rollback to savepoint case_calculation_failure`.execute(db);
		await sql`release savepoint case_calculation_failure`.execute(db);
	}
}

test("a mixed column tests only the chosen if branch but evaluates every coalesce argument", async ({
	db,
}) => {
	const ctx = { ...context(db, "UTC"), deviceCaseCalculation: true as const };
	const first = term(literal("shown"));
	const fails: Expression = {
		kind: "call",
		fn: "count-selected",
		args: [term(literal(5))],
	};
	const display = (expression: Expression) =>
		db
			.selectNoFrom(compileRecordColumnValue(expression, ctx).as("shown"))
			.executeTakeFirstOrThrow();
	expect(await display(ifExpr(eq(first, first), first, fails))).toEqual({
		shown: "shown",
	});
	await expect(display(coalesce(first, fails))).rejects.toMatchObject({
		code: "22023",
	});
});

test("a reached column evaluates failing coalesce arguments, empty indexes and ordered conditions", async ({
	db,
}) => {
	await seed(db);
	await db
		.updateTable("cases")
		.set({ case_name: "Ada" })
		.where("case_id", "=", CHILD)
		.execute();
	const name = term(prop("visit", "case_name"));
	const ada = eq(name, literal("Ada"));
	const shown = term(literal("shown"));
	const suffix = term(literal("!"));
	const cut: Expression = {
		kind: "call",
		fn: "substr",
		args: [name, term(literal(0)), term(literal(-99))],
	};
	const checksum: Expression = {
		kind: "call",
		fn: "checksum",
		args: [term(literal("verhoeff")), name],
	};
	const countNumber: Expression = {
		kind: "call",
		fn: "count-selected",
		args: [term(literal(5))],
	};
	const one = term(literal(1));
	const index: Expression = {
		kind: "call",
		fn: "index-of",
		args: [term(literal("")), cut],
	};
	const invalid = eq(cut, shown);
	const yes = eq(one, one);
	const no = eq(one, term(literal(2)));
	const examples: [Expression, string][] = [
		[concat(shown, index, suffix), "22011"],
		[and(invalid, no), "22011"],
		[or(invalid, yes), "22011"],
		[ifExpr(and(invalid, no), shown, suffix), "22011"],
		[ifExpr(or(invalid, yes), shown, suffix), "22011"],
		// The substring makes concat read UTF-16 units. The checksum takes
		// the plain text path and sits between two nonempty values.
		[concat(coalesce(shown, cut), suffix), "22011"],
		[concat(coalesce(shown, checksum, shown), suffix), "22023"],
		[arith("+", coalesce(one, countNumber), one), "22023"],
		[ifExpr(eq(coalesce(shown, cut), shown), shown, suffix), "22011"],
	];
	for (const [reading, projection] of [
		["casedb", "display"],
		["casedb", "text"],
		["results", "display"],
	] as const) {
		const ctx: ExpressionCompileContext = {
			...context(db, "UTC", reading),
			...(projection === "display" && { deviceCaseCalculation: true }),
		};
		const read = (expression: Expression, id: string) =>
			db
				.selectFrom("cases as c")
				.where("c.case_id", "=", id)
				.select(
					sql<string>`(${compileRecordColumnValue(expression, ctx, projection)})::text`.as(
						"value",
					),
				)
				.executeTakeFirstOrThrow();
		for (const [body, code] of examples) {
			const column = ifExpr(ada, body, term(literal(2)));
			expect(await read(column, SECOND)).toEqual({ value: "2" });
			await sql`savepoint nested_fallback`.execute(db);
			try {
				await expect(read(column, CHILD)).rejects.toMatchObject({ code });
			} finally {
				await sql`rollback to savepoint nested_fallback`.execute(db);
				await sql`release savepoint nested_fallback`.execute(db);
			}
		}
		// Evaluating each argument still leaves an inner if lazy.
		expect(await read(ifExpr(and(no, invalid), suffix, shown), CHILD)).toEqual({
			value: "shown",
		});
		expect(await read(ifExpr(or(yes, invalid), shown, suffix), CHILD)).toEqual({
			value: "shown",
		});
		const safe = concat(coalesce(shown, ifExpr(ada, name, cut)), suffix);
		expect(await read(safe, CHILD)).toEqual({ value: "shown!" });
	}
});

test("prints a mixed choice inside string and concat before sorting or displaying the column", async ({
	db,
}) => {
	const zero = term(literal(0));
	const text = (value: string) => term(literal(value));
	const one = term(literal(1));
	const yes = eq(one, one);
	const no = eq(one, zero);
	const string = (value: Expression): Expression => ({
		kind: "call",
		fn: "string",
		args: [value],
	});
	const half = (start: number): Expression => ({
		kind: "call",
		fn: "substr",
		args: [text("A😀B"), term(literal(start)), term(literal(start + 1))],
	});
	const nan = arith("div", zero, zero);
	const examples: [Expression, string][] = [
		[
			concat(text("Found: "), ifExpr(yes, text("one other"), zero)),
			"Found: one other",
		],
		[concat(text("Found: "), ifExpr(no, text("one other"), zero)), "Found: 0"],
		[string(ifExpr(yes, no, zero)), "false"],
		[string(coalesce(nan, text("Pending"))), "Pending"],
		[concat(half(0), coalesce(nan, text("Pending"))), "APending"],
		[concat(ifExpr(yes, half(1), zero), half(2)), "😀"],
		[concat(string(coalesce(nan, half(1))), half(2)), "😀"],
	];
	for (const reading of ["casedb", "results"] as const) {
		const ctx = context(db, "UTC", reading);
		const row = await db
			.selectNoFrom(
				examples.flatMap(([expression], index) => [
					compileRecordColumnValue(expression, {
						...ctx,
						deviceCaseCalculation: true,
					}).as(`shown_${index}`),
					compileRecordColumnValue(expression, ctx, "text").as(
						`ordered_${index}`,
					),
				]),
			)
			.executeTakeFirstOrThrow();
		for (const [index, [expression, expected]] of examples.entries()) {
			expect(row[`shown_${index}`], JSON.stringify(expression)).toBe(expected);
			expect(row[`ordered_${index}`], JSON.stringify(expression)).toBe(
				expected,
			);
		}
	}
});

test("a mixed column keeps printable non-finite numbers but never orders NaN in its result or guard", async ({
	db,
}) => {
	const num = (value: number) => term(literal(value));
	const divide = (value: number) => arith("div", num(value), num(0));
	const nan = divide(0);
	const pending = term(literal("pending"));
	const choose = (value: Expression) =>
		ifExpr(eq(num(1), num(1)), value, pending);
	const examples: [Expression, string, number?][] = [
		[choose(gt(nan, num(-1))), "false"],
		[choose(gte(nan, nan)), "false"],
		[ifExpr(gt(nan, num(-1)), num(1), pending), "pending"],
		[choose(gt(divide(1), num(1))), "true"],
		[choose(gt(num(-1), divide(-1))), "true"],
		[choose(nan), "NaN"],
		[arith("+", choose(num(2)), num(1)), "3", 3],
		[{ kind: "call", fn: "string-length", args: [choose(num(12))] }, "2", 2],
		[
			{
				kind: "call",
				fn: "string-length",
				args: [ifExpr(eq(num(1), num(2)), num(12), pending)],
			},
			"7",
			7,
		],
		[{ kind: "call", fn: "abs", args: [choose(num(-2))] }, "2", 2],
		[
			arith("+", ifExpr(eq(num(1), num(2)), num(2), pending), num(1)),
			"NaN",
			Number.NaN,
		],
		[
			arith(
				"*",
				ifExpr(eq(num(1), num(2)), num(2), term(literal("02"))),
				num(4),
			),
			"8",
			8,
		],
		[choose(divide(1)), "Infinity"],
		[choose(divide(-1)), "-Infinity"],
		[coalesce(nan, pending), "pending"],
		[coalesce(dateCoerce(nan), pending), "pending"],
		[coalesce(term(literal("NaN")), num(9)), "NaN"],
	];
	const sort = context(db, "UTC");
	const display = { ...sort, deviceCaseCalculation: true as const };
	const row = await db
		.selectNoFrom(
			examples.flatMap(([expression], index) => [
				compileRecordColumnValue(expression, display).as(`shown_${index}`),
				compileRecordColumnValue(expression, sort, "text").as(
					`ordered_${index}`,
				),
			]),
		)
		.executeTakeFirstOrThrow();
	for (const [index, [expression, expected, numeric]] of examples.entries()) {
		// An arithmetic result is numeric even when its operands vary by row.
		expect(row[`shown_${index}`], JSON.stringify(expression)).toBe(
			numeric ?? expected,
		);
		expect(row[`ordered_${index}`], JSON.stringify(expression)).toBe(expected);
	}
});

test("reads JSONObject strings through record slots and composed case expressions", async ({
	db,
}) => {
	await seed(db);
	const cases = [
		['{"value":"Ada","nested":[{},null]}', "value", "Ada"],
		["{name:Ada;number:1,} trailing", "name", "Ada"],
		["{name:'Ada\\'s case',arr:[ , 1]}", "name", "Ada's case"],
		["{name:'Ada',arr:[1,,2]}", "name", ""],
		["{name:'Ada',embedded:{other:1,other:2}}", "name", ""],
		["{name:'Ada',name:0}", "name", ""],
		["{true:'yes'}", "true", "yes"],
		["{value:FALSE}", "value", ""],
		["{value:null}", "value", ""],
		["{value:01}", "value", "01"],
		["{value:01.0}", "value", ""],
		["{value:1.0f}", "value", ""],
		["{value:1e9999}", "value", ""],
		["{9223372036854775807:'long'}", "9223372036854775807", "long"],
		["{-.5:'decimal',-0.00:'zero'}", "-0.5", "decimal"],
		["{-0.00:'zero'}", "-0.0", "zero"],
		["{1e2:'exponent'}", "1E+2", "exponent"],
		["{0x1.0p2:'hex'}", "4.0", "hex"],
		["{name:'\\uD83D\\uDE00'}", "name", "😀"],
		["{name:'\\uD83D'}", "name", "1"],
		["{name:'\\u0000'}", "name", "1"],
		["{\\uD83D:'bad'}", "name", ""],
		["['outside']", "0", ""],
	];
	for (const reading of ["casedb", "results"] as const) {
		const ctx = context(db, "UTC", reading);
		const selected = await ctx.db
			.selectNoFrom(
				cases.map(([source, name], i) => {
					const read: Expression = {
						kind: "call",
						fn: "json-property",
						args: [term(literal(source)), term(literal(name))],
					};
					const calculation: Expression =
						source.endsWith("uD83D'}") || source.endsWith("u0000'}")
							? { kind: "call", fn: "string-length", args: [read] }
							: read;
					return sql<string>`(${compileExpression(calculation, ctx)})::text`.as(
						`json_${i}`,
					);
				}),
			)
			.executeTakeFirstOrThrow();
		expect(Object.values(selected)).toEqual(cases.map(([, , value]) => value));
	}
});

test("rewrites complete and intermediate UTF-16 strings in calculated case columns", async ({
	db,
}) => {
	await seed(db);
	const ctx = context(db, "UTC", "results");
	const text = (value: string) => term(literal(value));
	const num = (value: number) => term(literal(value));
	const call = (
		fn: Extract<Expression, { kind: "call" }>["fn"],
		...args: Expression[]
	): Expression => ({
		kind: "call",
		fn,
		args,
	});
	const substring = (from: number, to: number) =>
		call("substr", text("A😀B"), num(from), num(to));
	const compressedId = (
		value: number,
		growth: string,
		lead: string,
		body: string,
		width: number,
	) =>
		call(
			"id-compress",
			num(value),
			text(growth),
			text(lead),
			text(body),
			num(width),
		);
	const examples = [
		[call("substring-before", text("north/north/south"), text("/")), "north"],
		[
			call("substring-after", text("north/north/south"), text("/")),
			"north/south",
		],
		[call("substring-before", text("east"), text("")), ""],
		[call("substring-after", text("east"), text("")), "east"],
		[call("substring-after", text("east"), text("absent")), "east"],
		[call("substring-before", text("aĀa"), text("愁")), ""],
		[call("translate", text("aaa"), text("aa"), text("b")), ""],
		[call("translate", text("abc"), text("aac"), text("pqr")), "pbr"],
		[call("translate", text("😀🚂😀"), text("😀"), text("🚂")), "🚂🚂🚂"],
		[call("count-selected", text(" a  b  ")), "3"],
		[call("count-selected", text("    ")), "0"],
		// index-of gives '' where it finds nothing: text, which Core counts.
		[call("count-selected", call("index-of", text("b a"), text("none"))), "0"],
		// A selection between a number and text is Core's text of the value
		// it chose, never a cast of the text to a number.
		[
			{
				kind: "coalesce",
				values: [
					{ kind: "arith", op: "div", left: num(0), right: num(0) },
					text("b"),
				],
			},
			"b",
		],
		[{ kind: "coalesce", values: [num(-0.5), text("b")] }, "-0.5"],
		[call("selected-at", text(" a  b  "), num(0)), ""],
		[call("selected-at", text(" a  b  "), num(2.9)), "b"],
		[call("is-selected", text("A B"), text("\tB\n")), "true"],
		[call("is-selected", text("AB B"), text("A")), "false"],
		[call("sort", text("😀 A \ue000")), "A 😀 \ue000"],
		[call("sort-by", text("b a c"), text("1 1 0")), "c a b"],
		[
			call("sort-by", text("b a c b"), text("1 1 0 1"), { kind: "match-none" }),
			"b b a c",
		],
		[call("sort", text("b a"), text("false")), "a b"],
		[call("join-chunked", text("/"), num(-2), text("😀A"), text("B")), "😀/AB"],
		[call("join-chunked", text("/"), num(0), text(""), text("A")), "A"],
		[call("boolean", text("false")), "true"],
		[call("boolean", text("")), "false"],
		[call("boolean", num(0.0000000000001)), "false"],
		[call("boolean", num(-0.00000000001)), "true"],
		[call("boolean-from-string", text("TRUE")), "true"],
		[call("boolean-from-string", text("  true ")), "false"],
		[call("boolean-from-string", num(1)), "true"],
		[call("contains", text("A😀B"), substring(1, 2)), "true"],
		[call("contains", text("aĀa"), text("愁")), "false"],
		[call("ends-with", text("A😀B"), text("😀B")), "true"],
		[call("ends-with", text("a"), text("aa")), "false"],
		[call("ends-with", text(""), text("")), "true"],
		[call("checksum", text("verhoeff"), text("")), "0"],
		[call("checksum", text("verhoeff"), text("41310785898")), "4"],
		[call("checksum", text("verhoeff"), text("٤١٣1０7٨5٨9٨")), "4"],
		[call("checksum", text("verhoeff"), num(236)), "3"],
		[compressedId(0, "CD", "AB", "ABCDE", 1), "AA"],
		[compressedId(9, "CD", "AB", "ABCDE", 1), "BE"],
		[compressedId(10.9, "CD", "AB", "ABCDE", 1.9), "DAA"],
		[compressedId(0, "CD", "A", "", 0), "A"],
		[call("string-length", compressedId(1, "😀", "A", "", 0)), "2"],
		[call("string-length", compressedId(1, "CD", "A", "01", 63)), "64"],
		[
			call(
				"checksum",
				{ kind: "concat", parts: [text("ver"), text("hoeff")] },
				text("７"),
			),
			"0",
		],
		[call("checklist", num(0), num(0)), "true"],
		[
			call(
				"checklist",
				num(1.9),
				num(1.9),
				text("false"),
				num(0),
				num(1e-13),
				text(""),
			),
			"true",
		],
		[call("checklist", num(-2), num(-1), num(19), num(20)), "true"],
		[call("checklist", num(0), text("bad"), text("yes")), "false"],
		[
			call(
				"weighted-checklist",
				num(-2),
				num(-2),
				{ kind: "match-all" },
				num(-2),
				{ kind: "match-none" },
				text("bad"),
			),
			"true",
		],
		[call("weighted-checklist", num(0), num(3), num(1), text("bad")), "false"],
		[
			call(
				"weighted-checklist",
				num(1),
				num(1),
				num(1),
				num(1e16),
				num(1),
				num(-1e16),
				num(1),
				num(1),
			),
			"true",
		],
		[call("index-of", text(" a  b a "), text("")), "0"],
		[call("index-of", text(" a  b a "), text("a")), "1"],
		[call("index-of", text(" a  b a "), text("none")), ""],
		[call("number", call("index-of", text("b a"), text("a"))), "1"],
		[call("number", call("index-of", text("b a"), text("none"))), "NaN"],
		[call("join", text("/")), ""],
		[call("join", text("/"), text("b  a ")), "b  a "],
		[
			call("join", text("/"), call("distinct-values", text(" b  a b "))),
			"/b/a",
		],
		[
			call("index-of", call("distinct-values", text("b  a b c")), text("c")),
			"2",
		],

		[
			call(
				"string-length",
				call("substring-before", text("A😀B"), substring(2, 3)),
			),
			"2",
		],
		[
			{
				kind: "concat",
				parts: [
					call("substring-after", substring(1, 2), text("")),
					substring(2, 3),
				],
			},
			"😀",
		],
	] satisfies [Expression, string][];
	for (const reading of ["casedb", "results"] as const) {
		const columns = examples.map(([expression], index) =>
			sql<string>`(${compileExpression(expression, { ...ctx, reading })})::text`.as(
				`value_${index}`,
			),
		);
		const result = await db.selectNoFrom(columns).executeTakeFirstOrThrow();
		expect(Object.values(result)).toEqual(
			examples.map(([, expected]) => expected),
		);
	}
	for (const invalid of [
		call("checksum", text("Verhoeff"), text("236")),
		call("checksum", text("verhoeff"), text("𝟚36")),
		call("checksum", text("verhoeff"), num(66671496237)),
		// index-of finds a number here, which Core's count-selected fails on.
		call("count-selected", call("index-of", text("b a"), text("a"))),
		// A number, a yes or no or a date where Core reads text fails every
		// row, as Core fails it (`XPathCountSelectedFunc.java::evalBody`,
		// `XPathSelectedFunc.java::multiSelected`,
		// `FunctionUtils.java::getSequence`).
		call("count-selected", num(5)),
		call("count-selected", {
			kind: "arith",
			op: "div",
			left: num(0),
			right: num(0),
		}),
		call("count-selected", call("boolean", text("a"))),
		call("count-selected", { kind: "today" }),
		call("is-selected", text("1 2"), num(1)),
		call("is-selected", num(12), text("12")),
		call("selected-at", num(5), num(0)),
		call("index-of", num(5), text("5")),
		call("join", text(" "), call("distinct-values", num(5))),
	]) {
		await expectCaseCalculationFailure(invalid, ctx, "22023");
	}
	await expectCaseCalculationFailure(
		compressedId(0, "AB", "BC", "01", 1),
		ctx,
		"22023",
	);
	await expectCaseCalculationFailure(
		compressedId(1, "CD", "A", "01", 64),
		ctx,
		"22012",
	);
});

// Core divides binary64 values (`XPathArithExpr.java::evalRaw`): a nonzero
// by zero is an infinity, and zero by zero or any remainder by zero is NaN,
// which SQL carries as null. Postgres raises "division by zero" instead, so
// a reading that divides without the guard fails the whole query.
test("divides by zero as Core does in every reading", async ({ db }) => {
	await seed(db);
	const num = (value: number) => term(literal(value));
	const examples = [
		[arith("div", num(1), num(0)), "Infinity"],
		[arith("div", num(-1), num(0)), "-Infinity"],
		[arith("div", num(0), num(0)), null],
		[arith("mod", num(5), num(0)), null],
		[arith("mod", num(0), num(0)), null],
		[arith("mod", num(7), num(3)), "1"],
		[arith("quotient", num(7), num(0)), "Infinity"],
		[arith("quotient", num(-7), num(0)), "-Infinity"],
		[arith("quotient", num(0), num(0)), null],
		[arith("quotient", num(7), num(2)), "3"],
	] satisfies [Expression, string | null][];
	for (const reading of ["casedb", "results", "search"] as const) {
		const ctx = context(db, "UTC", reading);
		const result = await db
			.selectNoFrom(
				examples.map(([expression], index) =>
					sql<string>`(${compileExpression(expression, ctx)})::text`.as(
						`value_${index}`,
					),
				),
			)
			.executeTakeFirstOrThrow();
		expect(Object.values(result), reading).toEqual(
			examples.map(([, expected]) => expected),
		);
	}
});

test("calculated case columns keep Core numeric results in lists and Search Details", async ({
	db,
}) => {
	await seed(db);
	const store = new PostgresCaseStore({
		db,
		projectId: PROJECT,
		actorUserId: "actor",
		ownerId: "owner",
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	const num = (value: number) => term(literal(value));
	const call = (
		fn: Extract<Expression, { kind: "call" }>["fn"],
		...args: Expression[]
	): Expression => ({
		kind: "call",
		fn,
		args,
	});
	const cases: [Expression, string][] = [
		[call("pow", num(-2), num(3)), "-8"],
		[call("min", num(7), num(3), num(9)), "3"],
		[call("max", num(7), num(3), num(9)), "9"],
		[call("sqrt", num(9)), "3"],
		[call("exp", num(0)), "1"],
		[call("log", num(1)), "0"],
		[call("log10", num(100)), "2"],
		[call("sin", num(0)), "0"],
		[call("cos", num(0)), "1"],
		[call("tan", num(0)), "0"],
		[call("asin", num(0)), "0"],
		[call("acos", num(1)), "0"],
		[call("atan", num(0)), "0"],
		[call("atan2", num(0), num(1)), "0"],
		[call("round", arith("*", call("pi"), num(1000))), "3142"],
		[call("sqrt", num(-1)), "NaN"],
		[call("log", num(0)), "-Infinity"],
		[call("exp", num(1000)), "Infinity"],
		[call("pow", num(1), arith("div", num(1), num(0))), "NaN"],
		[
			arith(
				"div",
				num(1),
				call("min", num(0), arith("*", num(-0.00001), num(0))),
			),
			"-Infinity",
		],
	];
	const columns = cases.map(([expression], index) =>
		calculatedColumn(
			testUuid(`case-math-${index}`),
			"Math result",
			concat(expression),
		),
	);
	const query = {
		appId: APP,
		caseType: "visit",
		caseTypeSchemas: SCHEMAS,
		calculated: columns,
		caseIds: [CHILD],
	};
	for (const reading of [CASEDB_READING, SEARCH_READING]) {
		const [row] = await store.query({ ...query, reading });
		expect(columns.map(({ uuid }) => row.calculated[uuid])).toEqual(
			cases.map(([, result]) => result),
		);
	}
});

test("columns display and order by the date and time text held on the device", async ({
	db,
}) => {
	const store = new PostgresCaseStore({
		db,
		projectId: PROJECT,
		actorUserId: "actor",
		ownerId: "owner",
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	// Retained text from before a property was typed stays on the result
	// node. Casting the two valid times would tie them and put A before B.
	const retained = testUuid("visit-with-retained-time");
	const visits = [
		[CHILD, "A", "10:00:00.000Z", "waiting", "waiting"],
		[SECOND, "B", "10:00:00", "waiting", "review"],
		[retained, "C", "waiting", "10:00:00.000Z", "yesterday"],
	] as const;
	await db
		.insertInto("cases")
		.values(
			visits.map(([id, name, clock, otherClock, day]) =>
				makeCaseRow({
					app_id: APP,
					project_id: PROJECT,
					case_type: "visit",
					case_id: id,
					case_name: name,
					modified_on: INSTANT,
					properties: JSON.stringify({
						clock,
						other_clock: otherClock,
						day,
						attempt_at: "2026-09-29T23:57:00.123-07:00",
						tags: id === CHILD ? ["blue", "red"] : [],
					}),
				}),
			),
		)
		.execute();
	const schemas = new Map(SCHEMAS);
	const visit = schemas.get("visit");
	if (!visit) throw new Error("No visit type.");
	schemas.set("visit", {
		...visit,
		properties: [
			...visit.properties,
			{ name: "clock", label: proseText("Time"), data_type: "time" },
			{
				name: "other_clock",
				label: proseText("Other time"),
				data_type: "time",
			},
			{ name: "day", label: proseText("Day"), data_type: "date" },
			{ name: "tags", label: proseText("Tags"), data_type: "multi_select" },
		],
	});
	const fallback = (name: string) =>
		calculatedColumn(
			testUuid(`held-search-${name}`),
			name,
			coalesce(term(prop("visit", name)), term(literal("missing"))),
		);
	const time = fallback("clock");
	const clock = term(prop("visit", "clock"));
	const bare = calculatedColumn(testUuid("bare-clock"), "Time", clock);
	// Both alternatives are Time properties, with no literal or mixed
	// result to force a text projection.
	const selected = calculatedColumn(
		testUuid("chosen-clock"),
		"Chosen time",
		ifExpr(
			eq(prop("visit", "case_name"), literal("B")),
			clock,
			term(prop("visit", "other_clock")),
		),
	);
	const date = fallback("day");
	const moment = fallback("attempt_at");
	const modified = fallback("last_modified");
	const tags = calculatedColumn(
		testUuid("held-search-tags"),
		"Tags",
		coalesce(term(prop("visit", "tags")), term(literal(0))),
	);
	const columns = [bare, selected, time, date, moment, modified, tags];
	// The first displayed field supplies the implicit ascending text order.
	// Web Apps also supplies the submitted Search prompts to its calculation.
	for (const [reading, key] of [
		[CASEDB_READING, selected],
		[SEARCH_READING, bare],
		[SEARCH_READING, selected],
		[SEARCH_READING, time],
		[SEARCH_READING, date],
	] as const) {
		const resultSearchAnswers =
			reading === SEARCH_READING ? new Map() : undefined;
		const displayed = [key, ...columns.filter((column) => column !== key)];
		const rows = await store.query({
			appId: APP,
			caseType: "visit",
			caseTypeSchemas: schemas,
			reading,
			bindings: { viewerTimeZone: "America/Los_Angeles" },
			calculated: displayed.map((column) => ({
				...column,
				resultSearchAnswers,
			})),
			sort: [key.expression, term(prop("visit", "case_id"))].map(
				(expression) => ({
					kind: "expression" as const,
					expression,
					...(resultSearchAnswers &&
						expression === key.expression && {
							resultColumnUuid: key.uuid,
							resultSearchAnswers,
						}),
					comparator: "text" as const,
					direction: "asc" as const,
					blanks: "first" as const,
				}),
			),
		});
		const expectedOrder =
			key === selected ? [SECOND, retained, CHILD] : [SECOND, CHILD, retained];
		expect(
			rows.map((row) => row.case_id),
			key.header,
		).toEqual(expectedOrder);
		const cells = Object.fromEntries(
			rows.map((row) => [row.case_id, row.calculated]),
		);
		expect(cells).toMatchObject({
			[SECOND]: {
				[bare.uuid]: "10:00:00",
				[selected.uuid]: "10:00:00",
				[time.uuid]: "10:00:00",
				[date.uuid]: "review",
				[tags.uuid]: "0",
			},
			[CHILD]: {
				[bare.uuid]: "10:00:00.000Z",
				[selected.uuid]: "waiting",
				[time.uuid]: "10:00:00.000Z",
				[date.uuid]: "waiting",
				[tags.uuid]: "blue red",
				[moment.uuid]: "2026-09-30T06:57:00.123000Z",
				[modified.uuid]:
					reading === SEARCH_READING
						? "2026-09-30T06:57:00.123000Z"
						: "2026-09-30",
			},
			[retained]: {
				[bare.uuid]: "waiting",
				[selected.uuid]: "10:00:00.000Z",
				[time.uuid]: "waiting",
				[date.uuid]: "yesterday",
			},
		});
	}
});

test("one store read gives its filter and its columns their own readings, in ordinary and grouped Results", async ({
	db,
}) => {
	await seed(db);
	const store = new PostgresCaseStore({
		db,
		projectId: PROJECT,
		actorUserId: "actor",
		ownerId: "owner",
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	const opened = term(prop("visit", "date_opened"));
	const modified = term(prop("visit", "last_modified"));
	const day = calculatedColumn(
		testUuid("reading-day-column"),
		"Opened",
		formatDate(opened, "%Y-%m-%d"),
	);
	const clock = calculatedColumn(
		testUuid("reading-clock-column"),
		"Modified",
		formatDate(modified, "%Y-%m-%d %H:%M"),
	);
	const byName = {
		kind: "expression" as const,
		expression: term(prop("visit", "case_name")),
		comparator: "text" as const,
		direction: "asc" as const,
		blanks: "first" as const,
	};
	const base = {
		appId: APP,
		caseType: "visit",
		caseTypeSchemas: SCHEMAS,
		bindings: { viewerTimeZone: "America/Los_Angeles" },
		calculated: [day, clock],
		// A plain `date_opened` key sorts by the columns' reading; under
		// casedb both cases restored with 30 September, so they
		// tie and the name decides (by their instants B opened first).
		sort: [
			{
				kind: "expression" as const,
				expression: opened,
				comparator: "text" as const,
				direction: "asc" as const,
				blanks: "first" as const,
			},
			byName,
		],
	};
	const browse = await store.query({ ...base, reading: CASEDB_READING });
	expect(browse.map((row) => row.case_id)).toEqual([CHILD, SECOND]);
	expect(browse.map((row) => row.calculated[day.uuid])).toEqual([
		"2026-09-30",
		"2026-09-30",
	]);
	expect(browse.map((row) => row.calculated[clock.uuid])).toEqual([
		"2026-09-30 00:00",
		"2026-09-30 00:00",
	]);
	// The stored row keeps its instant.
	expect(browse[0].opened_on).toEqual(INSTANT);

	// An effective Search's columns read the results row: the UTC day, and
	// `last_modified`'s instant shown in the viewer's zone.
	const results = await store.query({ ...base, reading: SEARCH_READING });
	expect(results.map((row) => row.calculated[day.uuid])).toEqual([
		"2026-09-30",
		"2026-09-30",
	]);
	expect(results.map((row) => row.calculated[clock.uuid])).toEqual([
		"2026-09-29 23:57",
		"2026-09-29 23:57",
	]);

	const grouped = await store.queryGrouped({
		...base,
		reading: CASEDB_READING,
		indexIdentifier: "parent",
		groupOffset: 0,
		groupLimit: 10,
	});
	expect(
		grouped.groups.flatMap((group) => group.rows).map((row) => row.case_id),
	).toEqual([CHILD, SECOND]);
	expect(
		grouped.groups
			.flatMap((group) => group.rows)
			.map((row) => row.calculated[day.uuid]),
	).toEqual(["2026-09-30", "2026-09-30"]);

	// The same filter: a casedb day promotes to the viewer's midnight
	// (30 September 07:00 UTC), which is after 30 September 06:45 UTC
	// for both cases. HQ's search compares the stored instants.
	const afterQuarterTo = gt(
		opened,
		term(datetimeLiteral("2026-09-30T06:45:00Z")),
	);
	const browseFiltered = await store.query({
		...base,
		reading: CASEDB_READING,
		predicate: afterQuarterTo,
	});
	expect(browseFiltered.map((row) => row.case_id)).toEqual([CHILD, SECOND]);
	const searchFiltered = await store.query({
		...base,
		reading: SEARCH_READING,
		predicate: afterQuarterTo,
	});
	expect(searchFiltered.map((row) => row.case_id)).toEqual([CHILD]);
	expect(
		await store.count({
			appId: APP,
			caseType: "visit",
			caseTypeSchemas: SCHEMAS,
			bindings: base.bindings,
			reading: SEARCH_READING,
			predicate: afterQuarterTo,
		}),
	).toBe(1);
});

test("mixed temporal branches promote casedb metadata at viewer midnight rather than the database timezone", async ({
	db,
	pgClient,
}) => {
	await seed(db);
	await pgClient.query("SET LOCAL TIME ZONE 'Asia/Kolkata'");
	const ctx = context(db, "America/Los_Angeles");
	const opened = term(prop("visit", "date_opened"));
	const custom = term(prop("visit", "attempt_at"));
	const yes = eq(term(literal(1)), term(literal(1)));
	for (const [expression, clock, instant] of [
		[ifExpr(yes, opened, custom), "00:00", "2026-09-30T07:00:00.000Z"],
		[coalesce(opened, custom), "00:00", "2026-09-30T07:00:00.000Z"],
		[
			switchExpr(term(literal(1)), [switchCase(literal(1), opened)], custom),
			"00:00",
			"2026-09-30T07:00:00.000Z",
		],
		[ifExpr(yes, custom, opened), "23:57", "2026-09-30T06:57:00.123Z"],
	] as const) {
		const row = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", CHILD)
			.select([
				compileExpression(expression, ctx).as("value"),
				compileExpression(formatDate(expression, "%Y-%m-%d %H:%M"), ctx).as(
					"formatted",
				),
				compileExpression(
					formatDate(
						dateAdd(expression, "days", term(literal(1))),
						"%Y-%m-%d %H:%M",
					),
					ctx,
				).as("tomorrow"),
			])
			.executeTakeFirstOrThrow();
		expect(row.value).toEqual(new Date(instant));
		const calendar = clock === "00:00";
		expect(row.formatted).toBe(
			`${calendar ? "2026-09-30" : "2026-09-29"} ${clock}`,
		);
		expect(row.tomorrow).toBe(
			`${calendar ? "2026-10-01" : "2026-09-30"} ${clock}`,
		);
	}
});

test("casedb comparisons use viewer midnight in direct and nested predicates independently of the database timezone", async ({
	db,
}) => {
	await seed(db);
	await db
		.updateTable("cases")
		.set({
			properties: JSON.stringify({ attempt_at: "2026-09-30T00:00:00-07:00" }),
		})
		.where("case_id", "=", CHILD)
		.execute();
	const ctx = context(db, "America/Los_Angeles");
	const opened = term(prop("visit", "date_opened"));
	const custom = term(prop("visit", "attempt_at"));
	const midnight = datetimeLiteral("2026-09-30T07:00:00Z");
	for (const zone of ["UTC", "Asia/Kolkata"]) {
		await sql`select set_config('TimeZone', ${zone}, true)`.execute(db);
		const row = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", CHILD)
			.select([
				sql<boolean>`${compilePredicate(eq(opened, custom), ctx)}`.as(
					"customEquality",
				),
				sql<boolean>`${compilePredicate(eq(opened, term(midnight)), ctx)}`.as(
					"literalEquality",
				),
				sql<boolean>`${compilePredicate(
					eq(
						opened,
						datetimeCoerce(
							concat(term(literal("2026-09-30T")), term(literal("07:00:00Z"))),
						),
					),
					ctx,
				)}`.as("convertedEquality"),
				sql<boolean>`${compilePredicate(isIn(opened, midnight), ctx)}`.as(
					"membership",
				),
				sql<boolean>`${compilePredicate(
					between(opened, { lower: midnight, upper: midnight }),
					ctx,
				)}`.as("range"),
				compileExpression(count(selfPath(), eq(opened, custom)), ctx).as(
					"selfCount",
				),
				compileExpression(
					switchExpr(
						opened,
						[switchCase(midnight, term(literal("midnight")))],
						term(literal("other")),
					),
					ctx,
				).as("selected"),
				sql<boolean>`${compilePredicate(
					eq(opened, term(datetimeLiteral(INSTANT.toISOString()))),
					context(db, "America/Los_Angeles", "search"),
				)}`.as("storedEquality"),
			])
			.executeTakeFirstOrThrow();
		expect(row).toEqual({
			customEquality: true,
			literalEquality: true,
			convertedEquality: true,
			membership: true,
			range: true,
			selfCount: 1,
			selected: "midnight",
			storedEquality: true,
		});
	}
	// This pins Nova's typed SQL semantics. Native raw DateData-vs-string
	// generalized equality has a separate, retained upstream boundary.
});

test("consumes present case property nodes in restore order and sealed Results order", async ({
	db,
}) => {
	await seed(db);
	for (const [id, properties] of [
		[CHILD, { phone: "a b", marked: "", weight: "9" }],
		[SECOND, { phone: "b" }],
		[PARENT, { phone: "a b", marked: "007", weight: "-2" }],
	] as const) {
		await db
			.updateTable("cases")
			.where("case_id", "=", id)
			.set({ properties: JSON.stringify(properties) })
			.execute();
	}
	const call = (
		fn: Extract<Expression, { kind: "call" }>["fn"],
		...args: Expression[]
	): Expression => ({ kind: "call", fn, args });
	const text = (value: string) => term(literal(value));
	const projection = (
		source: "casedb" | "search-results",
		property: string,
		first?: true,
	): Expression => ({
		kind: "project",
		of: { kind: "cases", source, where: [], ...(first && { first }) },
		value: { kind: "prop", property },
	});
	const local = projection("casedb", "phone");
	const results = projection("search-results", "phone");
	const localOrder = [PARENT, CHILD, SECOND] as const;
	const resultOrder = [SECOND, PARENT, CHILD] as const;
	const localContext = {
		...context(db, "UTC"),
		caseDatumSourceOrder: sql<{
			id: string;
			ordinal: number;
		}>`(select id, ordinal
			from unnest(${localOrder}::text[]) with ordinality as held(id, ordinal))`,
	};
	const resultContext = {
		...context(db, "UTC", "results"),
		searchResultIds: resultOrder,
	};
	const shown = (expr: Expression, ctx: ExpressionCompileContext) =>
		compileExpression(expr, ctx);
	const output = await db
		.selectNoFrom([
			shown(call("join", text("/"), local), localContext).as("local"),
			shown(call("join", text("/"), results), resultContext).as("results"),
			shown(
				call("join", text("/"), call("distinct-values", results)),
				resultContext,
			).as("unique"),
			shown(call("index-of", results, text("a b")), resultContext).as(
				"position",
			),
			shown(call("index-of", local, text("a")), localContext).as("missing"),
			shown(
				call("join", text("/"), projection("casedb", "marked")),
				localContext,
			).as("restored"),
			shown(
				call(
					"index-of",
					projection("casedb", "date_opened"),
					text("2026-09-30"),
				),
				localContext,
			).as("date"),
			shown(
				call(
					"index-of",
					call("distinct-values", projection("casedb", "date_opened")),
					text("2026-09-30"),
				),
				localContext,
			).as("dateText"),
			shown(
				call("join", text("/"), projection("search-results", "marked")),
				resultContext,
			).as("present"),
			shown(
				call(
					"checklist",
					term(literal(1)),
					term(literal(1)),
					projection("casedb", "marked"),
				),
				localContext,
			).as("checked"),
			shown(
				call(
					"weighted-checklist",
					term(literal(-2)),
					term(literal(-2)),
					projection("search-results", "marked"),
					projection("search-results", "weight"),
				),
				resultContext,
			).as("weighted"),
			shown(
				call(
					"weighted-checklist",
					term(literal(5)),
					term(literal(5)),
					projection("casedb", "marked", true),
					term(literal(5)),
				),
				localContext,
			).as("firstFlag"),
		])
		.executeTakeFirstOrThrow();
	expect(output).toEqual({
		local: "a b/a b/b",
		results: "b/a b/a b",
		unique: "b/a b",
		position: "1",
		missing: "",
		restored: "007/",
		date: "",
		dateText: "0",
		present: "007/",
		checked: true,
		weighted: true,
		firstFlag: true,
	});
	await expectCaseCalculationFailure(
		call(
			"weighted-checklist",
			term(literal(0)),
			term(literal(0)),
			projection("casedb", "marked"),
			projection("casedb", "phone"),
		),
		localContext,
		"22023",
	);
	await expectCaseCalculationFailure(
		call(
			"weighted-checklist",
			term(literal(5)),
			term(literal(5)),
			projection("casedb", "marked"),
			term(literal(5)),
		),
		localContext,
		"21000",
	);
	await expectCaseCalculationFailure(
		call("weighted-checklist", term(literal(-1)), term(literal(-1))),
		localContext,
		"22023",
	);
});
