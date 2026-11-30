// Compiler rejection paths run without a database; SQL semantics run in the harness.
import {
	DummyDriver,
	Kysely,
	PostgresAdapter,
	PostgresIntrospector,
	PostgresQueryCompiler,
} from "kysely";
import { afterAll, expect, it } from "vitest";
import type { CaseType } from "@/lib/domain";
import {
	eq,
	literal,
	match,
	multiSelectAny,
	neq,
	prop,
	sessionUser,
	subcasePath,
	term,
	within,
} from "@/lib/domain/expression/builders";
import { proseText } from "@/lib/domain/prose";
import {
	compilePredicate,
	type PredicateCompileContext,
} from "../compilePredicate";
import type { Database } from "../database";

const db = new Kysely<Database>({
	dialect: {
		createAdapter: () => new PostgresAdapter(),
		createDriver: () => new DummyDriver(),
		createIntrospector: (instance) => new PostgresIntrospector(instance),
		createQueryCompiler: () => new PostgresQueryCompiler(),
	},
});

const APP_ID = "app-uuid";
const OWNER_ID = "owner-uuid";

// `patient` schema — covers the full property surface every
// predicate-arm test needs: text, int, decimal, date, single_select,
// multi_select, geopoint, plus a `parent_type` for ancestor walks.
const PATIENT_SCHEMA: CaseType = {
	name: "patient",
	parent_type: "household",
	properties: [
		{ name: "nickname", label: proseText("Nickname"), data_type: "text" },
		{ name: "age", label: proseText("Age"), data_type: "int" },
		{ name: "bmi", label: proseText("BMI"), data_type: "decimal" },
		{ name: "dob", label: proseText("DOB"), data_type: "date" },
		{ name: "color", label: proseText("Color"), data_type: "single_select" },
		{ name: "tags", label: proseText("Tags"), data_type: "multi_select" },
		{ name: "loc", label: proseText("Location"), data_type: "geopoint" },
	],
};

const HOUSEHOLD_SCHEMA: CaseType = {
	name: "household",
	properties: [
		{ name: "size", label: proseText("Size"), data_type: "int" },
		{ name: "region", label: proseText("Region"), data_type: "text" },
	],
};

const CASE_TYPE_SCHEMAS = new Map<string, CaseType>([
	["patient", PATIENT_SCHEMA],
	["household", HOUSEHOLD_SCHEMA],
]);

function makeCtx(
	overrides: Partial<PredicateCompileContext> = {},
): PredicateCompileContext {
	return {
		reading: "search",
		db,
		appId: APP_ID,
		projectId: OWNER_ID,
		anchorAlias: "c",
		caseTypeSchemas: CASE_TYPE_SCHEMAS,
		bindings: {},
		...overrides,
	};
}

afterAll(async () => {
	await db.destroy();
});
it.each([5, true])("rejects non-string select token %s", (value) => {
	expect(() =>
		compilePredicate(
			multiSelectAny(
				prop("patient", "tags"),
				literal("urgent"),
				literal(value),
			),
			makeCtx(),
		),
	).toThrow(/string-typed token literals/);
});
it.each(["not-a-date", "0000-01-01"])(
	"rejects invalid literal fuzzy date %s",
	(value) => {
		expect(() =>
			compilePredicate(
				match(prop("patient", "dob"), value, "fuzzy-date"),
				makeCtx(),
			),
		).toThrow(/YYYY-MM-DD/);
	},
);

it.each([
	eq(
		prop("household", "region"),
		prop("household", "nickname", subcasePath("parent", "patient")),
	),
	eq(
		prop("household", "nickname", subcasePath("parent", "patient")),
		prop("household", "region"),
	),
	eq(
		prop("household", "nickname", subcasePath("primary", "patient")),
		prop("household", "nickname", subcasePath("secondary", "patient")),
	),
])("rejects mixed property scopes before SQL execution: %j", (predicate) => {
	expect(() =>
		compilePredicate(predicate, makeCtx({ currentCaseType: "household" })),
	).toThrow(expect.objectContaining({ reason: "mixed-property-scopes" }));
});

const valueList = (...values: (string | number | null)[]) => ({
	kind: "value-list" as const,
	items: values.map((value) => term(literal(value))) as [
		ReturnType<typeof term>,
		...ReturnType<typeof term>[],
	],
});
const compiledWhere = (predicate: Parameters<typeof compilePredicate>[0]) =>
	db
		.selectFrom("cases as c")
		.select("c.case_id")
		.where(compilePredicate(predicate, makeCtx()))
		.compile();

it("binds each listed value as its own parameter, and negates the list two-valued", () => {
	const hostile = "x'); SELECT 1; --";
	const list = valueList("a", hostile);
	const equal = compiledWhere(eq(prop("patient", "nickname"), list));
	expect(equal.sql).toContain(`"c"."properties"->>'nickname' in ($1, $2)`);
	expect(equal.parameters).toEqual(["a", hostile]);
	const differs = compiledWhere(neq(prop("patient", "nickname"), list));
	expect(differs.sql).toMatch(/not coalesce\(.* in \(\$1, \$2\), false\)/);
});

it.each([
	["dob", ["2026-02-30", "2026-2-1"]],
	["nickname", ["05", "5.0"]],
] as const)(
	"compares a list with %s's stored text exactly, never read as its type",
	(property, items) => {
		// HQ answers the list with exact `terms` on the stored text: nothing
		// is cast, and no item is dropped or respelled.
		const compiled = compiledWhere(
			eq(prop("patient", property), valueList(...items)),
		);
		expect(compiled.sql).toContain(
			`"c"."properties"->>'${property}' in (${items.map((_, index) => `$${index + 1}`).join(", ")})`,
		);
		expect(compiled.sql).not.toContain("cast(");
		expect(compiled.parameters).toEqual(items);
	},
);

it.each([
	["age", ["5.0", "05", " 5", "5e0", 5], ["5"]],
	["bmi", ["1.10", "2.50", 2.5, "1e-7"], ["1.1", "2.5", "0.0000001"]],
	["age", ["five", "5"], ["five", "5"]],
] as const)(
	"compares a list with %s's stored number by the text Nova stores for each item",
	(property, items, texts) => {
		// Nova stores a number property's value as the JSONB number, whose
		// text is its canonical spelling: a device's `1.10` is stored `1.1`,
		// so the item `'1.10'` is compared as `'1.1'`. An item that reads as
		// no number is kept as written.
		const compiled = compiledWhere(
			eq(prop("patient", property), valueList(...items)),
		);
		const raw = [...new Set(items.map(String))];
		const differs = JSON.stringify(raw) !== JSON.stringify(texts);
		const membership = (count: number, offset: number) =>
			`"c"."properties"->>'${property}' in (${Array.from({ length: count }, (_, i) => `$${i + offset}`).join(", ")})`;
		if (differs) {
			expect(compiled.sql).toContain(
				`case when jsonb_typeof("c"."properties"->'${property}') = $1 then ${membership(raw.length, 2)} else ${membership(texts.length, raw.length + 2)} end`,
			);
		} else expect(compiled.sql).toContain(membership(texts.length, 1));
		expect(compiled.sql).not.toContain("cast(");
		expect(compiled.parameters).toEqual(
			differs ? ["string", ...raw, ...texts] : texts,
		);
	},
);

it("matches a blank item against a property absent or empty, on any type", () => {
	// A device's blank answer is stored as the key's absence, and HQ's terms
	// [''] finds the case holding it blank.
	const compiled = compiledWhere(
		eq(prop("patient", "age"), valueList("", null, "3")),
	);
	expect(compiled.sql).toContain(
		`("c"."properties"->>'age' in ($1) or coalesce("c"."properties"->>'age', cast($2 as text)) = cast($3 as text))`,
	);
	expect(compiled.parameters).toEqual(["3", "", ""]);
	const blankOnly = compiledWhere(eq(prop("patient", "age"), valueList("")));
	expect(blankOnly.sql).not.toContain(" in (");
});

it("compares the case type and system text properties by their column's text", () => {
	const caseType = compiledWhere(
		eq({ kind: "term", term: { kind: "case-row-type" } }, valueList("patient")),
	);
	expect(caseType.sql).toContain(`"c"."case_type" in ($1)`);
	const owner = compiledWhere(
		eq(prop("patient", "owner_id"), valueList("u1", "u2")),
	);
	expect(owner.sql).toContain(`"c"."owner_id" in ($1, $2)`);
});

it("reads a multi-select's stored choices as the text a device stores", () => {
	const compiled = compiledWhere(
		eq(prop("patient", "tags"), valueList("urgent follow-up")),
	);
	expect(compiled.sql).toContain("string_agg(choice, ' ' order by ordinality)");
	expect(compiled.parameters).toContain("urgent follow-up");
});

it("binds a runtime radius and unit and never inlines them", () => {
	const ctx = makeCtx({
		bindings: {
			sessionUser: new Map([
				["radius", "5'); SELECT 1; --"],
				["unit", "meters'); SELECT 1; --"],
			]),
		},
	});
	const compiled = db
		.selectFrom("cases as c")
		.select("c.case_id")
		.where(
			compilePredicate(
				within(
					prop("patient", "loc"),
					term(literal("1 2")),
					term(sessionUser("radius")),
					term(sessionUser("unit")),
				),
				ctx,
			),
		)
		.compile();
	expect(compiled.parameters).toContain("5'); SELECT 1; --");
	expect(compiled.parameters).toContain("meters'); SELECT 1; --");
	expect(compiled.sql).not.toContain("SELECT 1");
});
