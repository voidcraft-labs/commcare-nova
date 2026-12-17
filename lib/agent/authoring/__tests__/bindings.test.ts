import { v7 as uuidv7 } from "uuid";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import { makeCanonicalGenesisDoc } from "@/lib/agent/__tests__/fixtures";
import {
	ROUTE,
	twoMenus,
	VISIT,
} from "@/lib/commcare/__tests__/menuFormRoutesFixture";
import {
	parseAuthoredFormExpression,
	parseProseReference,
} from "@/lib/doc/expressionText";
import { type CaseType, proseText } from "@/lib/domain";
import {
	checkExpression,
	inferRecordQuery,
	slotContext,
} from "@/lib/domain/expression";
import {
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { parseLookupRevision } from "@/lib/lookup/schema";
import { AuthoringScope } from "../bindings";
import { AuthoringInputError } from "../errors";
import { bindNamedIdentity } from "../identityBindings";
import { parseAuthoringMessage, printAuthoringMessage } from "../messages";
import { authoringEncoders } from "../output";
import { queryPrinter } from "../printQueryExpression";
import { parseQueryPredicate, parseQueryValue } from "../queryExpressions";
import { normalizeText, printAuthoringText } from "../text";

const household: CaseType = {
	name: "Household",
	properties: [
		{ name: "region", label: proseText("Region"), data_type: "text" },
	],
};
const patient: CaseType = {
	name: "Patient",
	parent_type: "Household",
	relationship: "child",
	properties: [{ name: "age", label: proseText("Age"), data_type: "int" }],
};

it("binds unique short field names without changing exact paths or accepting ambiguous names", () => {
	const date = testUuid("check-date");
	const otherDate = testUuid("other-check-date");
	const formUuid = testUuid("field-binding-form");
	const doc = buildDoc({
		modules: [
			{
				name: "Visits",
				forms: [
					{
						uuid: formUuid,
						name: "Visit",
						type: "registration",
						fields: [
							{
								id: "details",
								kind: "group",
								children: [{ uuid: date, id: "check_date", kind: "date" }],
							},
						],
					},
				],
			},
		],
	});
	const scope = new AuthoringScope({
		doc,
		fields: [
			{ uuid: date, path: "details/check_date", kind: "date" },
			{ uuid: date, path: "details/visit_date", kind: "date" },
		],
	});
	const authoring = {
		resolveFormExactName: scope.resolveFieldPath,
		resolveFormShortName: scope.resolveField,
	};
	const xpath = (source: string) =>
		parseAuthoredFormExpression(
			{
				doc,
				slot: { entity: "field", uuid: date, slot: "relevant" },
				lookup: new Map(),
				authoring,
			},
			source,
		);
	expect(parseQueryValue("#form/check_date", scope)).toEqual({
		kind: "term",
		term: { kind: "field", uuid: date },
	});
	expect(xpath("#form/visit_date != ''")).toMatchObject({
		kind: "neq",
		left: { kind: "term", term: { kind: "field", uuid: date } },
	});
	expect(
		normalizeText("Checked on {{check_date}}", (name) =>
			parseProseReference({ doc, formUuid, authoring }, name),
		).parts,
	).toContainEqual({ kind: "field-ref", uuid: date });
	expect(() => xpath("/data/check_date != ''")).toThrow(
		"check_date doesn't reach an available value",
	);
	expect(xpath("/data/details/check_date != ''")).toMatchObject({
		kind: "neq",
		left: { kind: "term", term: { kind: "field", uuid: date } },
	});
	expect(xpath("concat('/data/check_date', #form/check_date)")).toMatchObject({
		kind: "concat",
		parts: [
			{ kind: "term", term: { kind: "literal", value: "/data/check_date" } },
			{ kind: "term", term: { kind: "field", uuid: date } },
		],
	});
	const ambiguous = new AuthoringScope({
		doc,
		fields: [
			...scope.fields,
			{ uuid: otherDate, path: "history/check_date", kind: "date" },
		],
	});
	expect(() => parseQueryValue("#form/check_date", ambiguous)).toThrow(
		"ambiguous",
	);
	expect(ambiguous.resolveField(["wrong", "check_date"])).toBeUndefined();
	expect(ambiguous.resolveField(["details", "check_date"])).toBe(date);
	expect(ambiguous.resolveField([otherDate])).toBe(otherDate);
	const rooted = new AuthoringScope({
		doc,
		fields: [
			...ambiguous.fields,
			{ uuid: testUuid("root-check-date"), path: "check_date", kind: "date" },
		],
	});
	// A previously valid root path must not change when a nested field is added.
	expect(rooted.resolveField(["check_date"])).toBe(testUuid("root-check-date"));
});

it.each(["mé-trique", "Ωprobe", "probe߀"])(
	"retains the exact index %s in an authored record expression",
	(identifier) => {
		const doc = buildDoc({
			caseTypes: [
				household,
				{
					...patient,
					relations: [{ identifier, targetType: "Household" }],
				},
			],
		});
		const scope = new AuthoringScope({ doc, currentCaseType: "Patient" });
		const value = parseQueryValue(
			`via(ancestor('${identifier}'), #case/region)`,
			scope,
		);
		expect(value).toMatchObject({
			kind: "term",
			term: {
				caseType: "Patient",
				property: "region",
				via: { kind: "ancestor", via: [{ identifier }] },
			},
		});
		expect(inferRecordQuery(value, scope.typeContext).errors).toEqual([]);
		expect(parseQueryValue(queryPrinter(scope).value(value), scope)).toEqual(
			value,
		);
	},
);

it("binds related names on their destination while preserving the canonical origin", () => {
	const moduleUuid = testUuid("household-query-module");
	const doc = buildDoc({
		caseTypes: [household, patient],
		modules: [
			{
				uuid: moduleUuid,
				name: "Households",
				caseType: "Household",
				caseListConfig: caseListConfig([]),
			},
		],
	});
	const scope = new AuthoringScope({ doc, currentCaseType: "Patient" });
	const printer = queryPrinter(scope);
	expect(() => parseQueryValue("#record/Patient/age/typo", scope)).toThrow(
		"exactly one",
	);
	const value = parseQueryValue("via(ancestor('parent'), #case/region)", scope);
	expect(value).toEqual({
		kind: "term",
		term: {
			kind: "prop",
			caseType: "Patient",
			property: "region",
			via: { kind: "ancestor", via: [{ identifier: "parent" }] },
		},
	});
	expect(inferRecordQuery(value, scope.typeContext).errors).toEqual([]);
	expect(parseQueryValue(printer.value(value), scope)).toEqual(value);
	expect(() =>
		parseQueryValue("via(ancestor('parent'), #case/age)", scope),
	).toThrow("Household has no property age");
	expect(() => parseQueryValue("#Household/region", scope)).toThrow(
		"use a relationship",
	);
	const householdScope = new AuthoringScope({
		doc,
		currentCaseType: "Household",
	});
	const condition = parseQueryPredicate(
		"exists(children('Patient'), #case/age >= 18)",
		householdScope,
	);
	const conditionContext = slotContext(
		doc,
		{ entity: "module", uuid: moduleUuid, slot: "case_list_filter" },
		new Map(),
	);
	if (conditionContext === undefined)
		throw new Error("The household filter fixture has no expression context.");
	expect(checkExpression(condition, conditionContext).errors).toEqual([]);
	expect(
		parseQueryPredicate(
			queryPrinter(householdScope).predicate(condition),
			householdScope,
		),
	).toEqual(condition);
});

it("resolves identically named columns within the requested table and preserves nested lookup scope", () => {
	const doc = makeCanonicalGenesisDoc();
	const tables = ["Districts", "Clinics"].map((name) => ({
		id: lookupTableIdSchema.parse(uuidv7()),
		name,
		tag: name.toLowerCase(),
		definitionRevision: parseLookupRevision("0"),
		columns: ["code", "name"].map((wireName) => ({
			id: lookupColumnIdSchema.parse(uuidv7()),
			wireName,
			label: wireName,
			dataType: "text" as const,
		})),
	}));
	const scope = new AuthoringScope({ doc, tables });
	for (const table of tables) {
		const source = `lookup('${table.name}', 'name', #row/code = 'north')`;
		const value = parseQueryValue(source, scope);
		expect(value).toMatchObject({
			kind: "table-lookup",
			tableId: table.id,
			where: {
				left: { term: { tableId: table.id, columnId: table.columns[0].id } },
			},
		});
		expect(inferRecordQuery(value, scope.typeContext).errors).toEqual([]);
		expect(parseQueryValue(queryPrinter(scope).value(value), scope)).toEqual(
			value,
		);
	}
	const initial = parseQueryValue(
		"lookup('Districts', 'name', #row/code = 'north')",
		scope,
	);
	const collisionTables = tables.map((table) => ({
		...table,
		columns: table.columns.map((column, index) =>
			index === 1 ? { ...column, label: "code" } : column,
		),
	}));
	const collisionScope = new AuthoringScope({ doc, tables: collisionTables });
	expect(() =>
		collisionScope.forTable(tables[0].id).reference("row", ["code"]),
	).toThrow("ambiguous");
	const printed = queryPrinter(collisionScope).value(initial);
	expect(printed).toContain(tables[0].columns[0].id);
	expect(parseQueryValue(printed, collisionScope)).toEqual(initial);
	expect(() => parseQueryValue("#row/code", scope)).toThrow("data-table scope");
	expect(() =>
		parseQueryValue("lookup('Missing', 'name', true())", scope),
	).toThrow("not in this scope");
	const numericTable = {
		...tables[0],
		columns: tables[0].columns.map((column) => ({
			...column,
			dataType: "int" as const,
		})),
	};
	const scoped = new AuthoringScope({
		doc,
		tables: [numericTable],
		tableId: numericTable.id,
	});
	const filter = parseQueryPredicate("quotient(#row/code, 2) >= 1", scoped);
	const source = { optionsSource: { tableId: numericTable.id, filter } };
	const printedFilter = authoringEncoders(
		{ doc, tables: [numericTable] },
		source,
	).condition(filter, ["optionsSource", "filter"]);
	expect(printedFilter).toContain("#row/code");
	expect(parseQueryPredicate(String(printedFilter), scoped)).toEqual(filter);
});

it("rejects ambiguous field names and binds authored worker information by stable identity", () => {
	const uuid = testUuid("region");
	const doc = editDoc(makeCanonicalGenesisDoc(), (draft) => {
		draft.userProperties = {
			[uuid]: { uuid, slug: "region", label: "Region" },
		};
	});
	const a = testUuid("a"),
		b = testUuid("b");
	const scope = new AuthoringScope({
		doc,
		fields: [
			{ uuid: a, path: "age", kind: "int" },
			{ uuid: b, path: "age", kind: "int" },
			{ uuid: a, path: "demographics/age", kind: "int" },
		],
	});
	expect(() => parseQueryValue("#form/age", scope)).toThrow("ambiguous");
	expect(parseQueryValue("#form/demographics/age", scope)).toMatchObject({
		term: { kind: "field", uuid: a },
	});
	const value = parseQueryValue("user('region')", scope);
	const external = parseQueryValue("external-user('region')", scope);
	expect(external).toEqual({
		kind: "term",
		term: { kind: "session-user", field: "region" },
	});
	expect(parseQueryValue(queryPrinter(scope).value(external), scope)).toEqual(
		external,
	);
	expect(value).toEqual({
		kind: "term",
		term: { kind: "session-user-property", userPropertyUuid: uuid },
	});
	expect(() => parseQueryValue("user('Region')", scope)).toThrow(
		"capitalization",
	);
	const renamed = new AuthoringScope({
		doc: editDoc(doc, (draft) => {
			const property = draft.userProperties?.[uuid];
			if (property) property.slug = "district";
		}),
	});
	expect(queryPrinter(renamed).value(value)).toBe("user('district')");
	expect(parseQueryValue(queryPrinter(renamed).value(value), renamed)).toEqual(
		value,
	);
	expect(() => parseQueryValue("user('external')", renamed)).toThrow(
		AuthoringInputError,
	);
	expect(() => parseQueryValue("#user/username", renamed)).toThrow(
		AuthoringInputError,
	);
	expect(parseQueryValue("session('username')", renamed)).toMatchObject({
		term: { kind: "session-context", field: "username" },
	});
	expect(parseQueryValue("external-user('external')", renamed)).toMatchObject({
		term: { kind: "session-user", field: "external" },
	});
});

it("roundtrips message text and binds parent versus host references without changing literal braces", () => {
	const source =
		"Hi {{#recipient/first_name}}: {{#parent/region}}. Literal \\{{#case/age}} and C:\\\\data.";
	const message = parseAuthoringMessage(source, "Patient", [
		patient,
		household,
	]);
	expect(message.parts).toContainEqual({
		kind: "case-property",
		scope: "parent",
		caseType: "Household",
		property: "region",
	});
	expect(printAuthoringMessage(message)).toBe(source.replace("\\{{", "\\{\\{"));
	expect(
		parseAuthoringMessage(printAuthoringMessage(message), "Patient", [
			patient,
			household,
		]),
	).toEqual(message);
	expect(() =>
		parseAuthoringMessage("{{#host/region}}", "Patient", [patient, household]),
	).toThrow("no host");
	const extension: CaseType = { ...patient, relationship: "extension" };
	expect(
		parseAuthoringMessage("{{#host/region}}", "Patient", [extension, household])
			.parts,
	).toContainEqual({
		kind: "case-property",
		scope: "host",
		caseType: "Household",
		property: "region",
	});
	expect(() =>
		parseAuthoringMessage("{{#parent/region}}", "Patient", [
			extension,
			household,
		]),
	).toThrow("no parent");
});

it("keeps literal opening braces separate from an adjacent prose or message reference", () => {
	const uuid = testUuid("region");
	const doc = editDoc(makeCanonicalGenesisDoc(), (draft) => {
		draft.userProperties = {
			[uuid]: { uuid, slug: "region", label: "Region" },
		};
	});
	for (const text of ["{", "{{", "\\{", "{{prefix"]) {
		const prose = {
			parts: [
				{ kind: "text" as const, text },
				{ kind: "user-property-ref" as const, userPropertyUuid: uuid },
				{ kind: "text" as const, text: "}" },
			],
		};
		const printed = printAuthoringText(prose, doc);
		expect(
			normalizeText(printed, (source) => parseProseReference({ doc }, source)),
		).toEqual(prose);
		const message = {
			parts: [
				{ kind: "text" as const, text },
				{
					kind: "case-property" as const,
					caseType: "Patient",
					scope: "case" as const,
					property: "age",
				},
				{ kind: "text" as const, text: "}" },
			],
		};
		expect(
			parseAuthoringMessage(printAuthoringMessage(message), "Patient", [
				patient,
			]),
		).toEqual(message);
	}
});

it("resolves a menu by its UUID, name or id to exactly one module, and names it back only when the name is its own", () => {
	const doc = buildDoc({
		modules: [
			{ uuid: "menu-binding-households", name: "Households", id: "homes" },
			{ uuid: "menu-binding-a", name: "Clinics" },
			{ uuid: "menu-binding-b", name: "Clinics" },
			{ uuid: "menu-binding-shadow", name: "homes_list", id: "Households" },
		],
	});
	const [households, clinicA, clinicB, shadow] = doc.moduleOrder;
	const scope = new AuthoringScope({ doc });
	expect(scope.identity("module", households)).toBe(households);
	expect(scope.identity("module", "homes")).toBe(households);
	expect(scope.identity("module", "homes_list")).toBe(shadow);
	// "Households" is one menu's name and another's id: no single match.
	expect(() => scope.identity("module", "Households")).toThrow(
		`More than one menu is called Households. You can name the one you mean by its ID: ${households}, ${shadow}.`,
	);
	expect(() => scope.identity("module", "Clinics")).toThrow(
		`More than one menu is called Clinics. You can name the one you mean by its ID: ${clinicA}, ${clinicB}.`,
	);
	expect(scope.name("module", households)).toBe(households);
	expect(scope.name("module", clinicA)).toBe(clinicA);
	expect(scope.name("module", shadow)).toBe("homes_list");
	expect(() => scope.identity("module", "Wards")).toThrow(
		"This app has no menu called Wards. You can use one of its menus: Households, Clinics, Clinics, homes_list.",
	);
});

it("binds a listed form's name within the menu that owns it, not the menu listing it", () => {
	const doc = buildDoc({
		modules: [
			{
				uuid: "listed-binding-source",
				name: "Visits",
				forms: [
					{ uuid: "listed-binding-visit", name: "Visit", type: "survey" },
				],
			},
			{
				uuid: "listed-binding-other",
				name: "Clinics",
				forms: [
					{ uuid: "listed-binding-clinic", name: "Visit", type: "survey" },
				],
			},
			{ uuid: "listed-binding-route", name: "Visits again" },
		],
	});
	const [source, , route] = doc.moduleOrder;
	const input = {
		moduleUuid: route,
		listed_form: { sourceMenuUuid: source, formUuid: "Visit", included: false },
	};
	bindNamedIdentity({
		toolName: "updateModule",
		input,
		scope: { doc, moduleUuid: route },
		slot: {
			family: "form",
			path: ["listed_form", "formUuid"],
			value: "Visit",
			replace: (value) => {
				input.listed_form.formUuid = value;
			},
		},
	});
	expect(input.listed_form.formUuid).toBe(testUuid("listed-binding-visit"));
});

it("binds a form named through a listing menu to a form that menu shows, and not to one it hides", () => {
	const doc = twoMenus();
	const bind = (name: string) => {
		const input = {
			target: { kind: "form", moduleUuid: ROUTE, formUuid: name },
			entryPoint: { id: "clinic-visit-again" },
		};
		bindNamedIdentity({
			toolName: "addEntryPoint",
			input,
			scope: { doc },
			slot: {
				family: "form",
				path: ["target", "formUuid"],
				value: name,
				replace: (value) => {
					input.target.formUuid = value;
				},
			},
		});
		return input.target.formUuid;
	};
	expect(bind("Visit")).toBe(VISIT);
	expect(() => bind("Register")).toThrow(AuthoringInputError);
});
