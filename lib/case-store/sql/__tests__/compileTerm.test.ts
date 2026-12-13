// Compiler preconditions and parameter ownership do not need a live database.
// Value semantics, casts and relation reads run in the Postgres sibling suite.
import {
	DummyDriver,
	Kysely,
	PostgresAdapter,
	PostgresIntrospector,
	PostgresQueryCompiler,
} from "kysely";
import { afterAll, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	formField,
	input,
	literal,
	matchAll,
	prop,
	sessionContext,
	sessionUser,
} from "@/lib/domain/expression/builders";
import {
	chosenCaseId,
	chosenCaseProperty,
} from "@/lib/domain/expression/chosenCase";
import type { FormFieldRef } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { compileExpression } from "../compileExpression";
import {
	boundComparandValue,
	compileTerm,
	type TermCompileContext,
} from "../compileTerm";
import type { Database } from "../database";
import { subqueriesOf } from "../statementDb";

const db = subqueriesOf(
	new Kysely<Database>({
		dialect: {
			createAdapter: () => new PostgresAdapter(),
			createDriver: () => new DummyDriver(),
			createIntrospector: (instance) => new PostgresIntrospector(instance),
			createQueryCompiler: () => new PostgresQueryCompiler(),
		},
	}),
);
afterAll(async () => {
	await db.destroy();
});
const ctx: TermCompileContext = {
	reading: "search",
	db,
	appId: "app",
	projectId: "project",
	anchorAlias: "c",
	bindings: {},
	caseTypeSchemas: new Map([
		[
			"patient",
			{
				name: "patient",
				properties: [{ name: "nickname", label: proseText("Nickname") }],
			},
		],
	]),
};

it.each([
	[
		"missing-type",
		"nickname",
		/no schema registered for case type `missing-type`/,
	],
	[
		"patient",
		"missing-property",
		/property `missing-property` is not declared/,
	],
] as const)("rejects an unresolved %s.%s", (caseType, property, diagnostic) => {
	expect(() => compileTerm(prop(caseType, property), ctx)).toThrow(diagnostic);
});

const key = testUuid("runtime-key");
for (const { name, term, descriptor } of [
	{
		name: "search input",
		term: input(key),
		descriptor: /Missing binding for search input/,
	},
	{
		name: "session user",
		term: sessionUser("region"),
		descriptor: /Missing binding for session user field 'region'/,
	},
	{
		name: "form field",
		term: formField(key),
		descriptor: /Missing binding for form field/,
	},
]) {
	it(`rejects a missing ${name} value`, () => {
		expect(() => compileTerm(term, ctx)).toThrow(descriptor);
	});
}

it("binds runtime values in their own namespaces and keeps SQL-like text in parameters", () => {
	const hostileText = "O'Brien'); SELECT 'unexpected'; --";
	const bound = {
		...ctx,
		bindings: {
			searchInputs: new Map([[key, hostileText]]),
			formFields: new Map([[key, "form answer"]]),
			sessionUser: new Map([["userid", "worker data"]]),
			sessionContext: new Map([["userid", "authenticated user"]]),
		},
	};
	const compiled = db
		.selectNoFrom([
			compileTerm(input(key), bound).as("search"),
			compileTerm(formField(key), bound).as("form"),
			compileTerm(sessionUser("userid"), bound).as("worker"),
			compileTerm(sessionContext("userid"), bound).as("context"),
			compileTerm(literal(hostileText), bound).as("literal"),
			compileTerm(literal(42), bound).as("number"),
			compileTerm(literal(false), bound).as("boolean"),
		])
		.compile();
	expect(compiled.parameters).toEqual([
		hostileText,
		"form answer",
		"worker data",
		"authenticated user",
		hostileText,
		42,
		false,
	]);
	for (const value of compiled.parameters.filter(
		(value) => typeof value === "string",
	)) {
		expect(compiled.sql).not.toContain(value);
	}
});

it("binds absolute and relative paths to the active answer and current() to the bracket origin", () => {
	const root: TermCompileContext = {
		...ctx,
		reading: "casedb",
		bindings: { formFields: new Map([[key, "origin"]]) },
	};
	const bracket = {
		...root,
		bindings: {
			formFields: new Map([[key, "candidate"]]),
			originFormFields: root.bindings.formFields,
		},
	};
	const absolute: FormFieldRef = { ...formField(key), spelling: "absolute" };
	const current: FormFieldRef = { ...formField(key), spelling: "current" };
	const relative: FormFieldRef = { ...formField(key), spelling: "relative" };
	expect(boundComparandValue(absolute, root)?.value).toBe("origin");
	expect(boundComparandValue(relative, root)?.value).toBe("origin");
	expect(boundComparandValue(absolute, bracket)?.value).toBe("candidate");
	expect(boundComparandValue(relative, bracket)?.value).toBe("candidate");
	expect(boundComparandValue(current, bracket)?.value).toBe("origin");
	const filtered: FormFieldRef = {
		...absolute,
		filters: [{ step: formField(key), where: [matchAll()] }],
	};
	for (const path of [current, filtered]) {
		expect(boundComparandValue(path, root)).toBeUndefined();
		expect(() => compileTerm(path, root)).toThrow(/answer binding scope/);
	}
});

it("binds an unavailable session context value as the device's blank value", () => {
	const query = db
		.selectNoFrom(compileTerm(sessionContext("deviceid"), ctx).as("value"))
		.compile();
	expect(query.parameters).toEqual([""]);
});

const households = testUuid("chosen-case-households");
const chosenId = "household-1'); SELECT 'unexpected'; --";
const withChoice: TermCompileContext = {
	...ctx,
	reading: "casedb",
	bindings: { chosenCaseIds: { [households]: chosenId } },
	caseTypeSchemas: new Map([
		...ctx.caseTypeSchemas,
		[
			"household",
			{
				name: "household",
				properties: [{ name: "village", label: proseText("Village") }],
			},
		],
	]),
};

it("binds the case chosen in a menu, and reads its property from that case's row in the Project", () => {
	const compiled = db
		.selectNoFrom([
			compileExpression(chosenCaseId(households), withChoice).as("id"),
			compileExpression(
				chosenCaseProperty(households, "household", "village"),
				withChoice,
			).as("village"),
		])
		.compile();
	// The case id is an answer, so it must be a bound value in both
	// projections. The property read stays scoped to the app and Project.
	expect(compiled.parameters[0]).toBe(chosenId);
	expect(compiled.parameters.slice(-5)).toEqual([
		"app",
		"project",
		chosenId,
		"household",
		1,
	]);
	expect(compiled.parameters).toContain("village");
	expect(compiled.sql).not.toContain(chosenId);
});

it("refuses a chosen case the read does not carry", () => {
	const other = testUuid("chosen-case-other-menu");
	expect(() => compileExpression(chosenCaseId(other), withChoice)).toThrow(
		/carries no chosen case for menu/,
	);
	expect(() =>
		compileExpression(chosenCaseProperty(other, "household", "village"), {
			...withChoice,
			bindings: {},
		}),
	).toThrow(/carries no chosen case for menu/);
	// An inherited key is no chosen case.
	expect(() =>
		compileTerm(
			{
				kind: "session-datum",
				datum: { kind: "selected-case", module: "toString" as never },
			},
			withChoice,
		),
	).toThrow(/carries no chosen case/);
});
