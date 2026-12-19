import fc from "fast-check";
import { v7 as uuidv7 } from "uuid";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	asUuid,
	type BlueprintDoc,
	type CaseType,
	calculatedColumn,
	proseText,
	type SearchInputScreenPredicateSlot,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	FIXTURE_INPUT,
	FIXTURE_MODULE,
	PLATFORM_FEATURE_FIXTURES,
} from "@/lib/domain/__tests__/platformFeatureFixtures";
import {
	checkExpression,
	coalesce,
	concat,
	count,
	eq,
	gt,
	ifExpr,
	inferRecordQuery,
	literal,
	matchAll,
	matchNone,
	prop,
	recordQueryContext,
	slotContext,
	switchCase,
	switchExpr,
	term,
	termSchema,
} from "@/lib/domain/expression";
import {
	chosenCaseId,
	chosenCaseProperty,
} from "@/lib/domain/expression/chosenCase";
import { DISTANCE_UNITS } from "@/lib/domain/expression/distance";
import type { Expression } from "@/lib/domain/expression/types";
import {
	callCell,
	held,
	siteCallCell,
} from "@/lib/domain/expression/vocabulary/cells";
import {
	type ExpressionSite,
	SITE_FACTS,
} from "@/lib/domain/expression/vocabulary/sites";
import { lookupMemberIdSchema } from "@/lib/domain/lookupIds";
import { webAppsDevice } from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { previewExpressionContext } from "@/lib/preview/engine/expressionContext";
import {
	previewAsMe,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import {
	evaluatePreviewSearchExpression,
	evaluatePreviewSearchPredicate,
} from "@/lib/preview/engine/searchExpressionEvaluation";
import { AuthoringScope, authoringValueScope } from "../bindings";
import { AuthoringInputError } from "../errors";
import {
	parseAuthoringExpression,
	quoteAuthoringLiteral,
} from "../expressionSyntax";
import { type QueryPrintContext, queryPrinter } from "../printQueryExpression";
import {
	parseQueryCaseNodeTest,
	parseQueryPredicate,
	parseQueryValue,
	type QueryBindings,
} from "../queryExpressions";
import { recordDialectRoundTrip, recordSlotScope } from "../recordRoundTrip";

const knownIds = new Set<string>();
const lookupIds = new Map<string, string>();
const identity = (kind: string, name: string) => {
	if (knownIds.has(name)) return name;
	const key = `${kind}/${name}`;
	let uuid: string;
	if (kind === "table" || kind === "column" || kind.startsWith("member/")) {
		uuid = lookupIds.get(key) ?? uuidv7();
		lookupIds.set(key, uuid);
	} else uuid = testUuid(name);
	knownIds.add(uuid);
	return uuid;
};
function bindings(caseType = "Client", tableId?: string): QueryBindings {
	return {
		currentCaseType: caseType,
		choice: (_field, value) => value,
		typeContext: recordQueryContext({
			knownInputs: [],
			currentCaseType: caseType,
			caseTypes: [
				{
					name: "Client",
					properties: [
						{ name: "age", data_type: "int", label: proseText("Age") },
					],
				},
			],
		}),
		identity,
		memberIdentity: (table, column, name) =>
			lookupMemberIdSchema.parse(
				identity(`member/${table}/${column ?? ""}`, name),
			),
		chosenCaseMenu(name) {
			return { module: asUuid(identity("module", name)), caseType: "Client" };
		},
		openingSupply(kind, name) {
			return {
				kind: "session-datum",
				datum:
					kind === "form-selection"
						? { kind, selection: asUuid(identity("module", name)) }
						: { kind, datum: asUuid(identity("module", name)) },
			};
		},
		reference(namespace, path) {
			const name = path.join("/");
			if (namespace === "form")
				return { kind: "field", uuid: asUuid(identity("field", name)) };
			if (namespace === "search")
				return {
					kind: "input",
					searchInputUuid: asUuid(identity("search", name)),
				};
			if (namespace === "user") return { kind: "session-user", field: name };
			if (namespace === "row")
				return termSchema.parse({
					kind: "table-column",
					tableId,
					columnId: identity("column", name),
				});
			return {
				kind: "prop",
				caseType:
					namespace === "case"
						? caseType
						: namespace === "record"
							? path[0]
							: namespace,
				property: namespace === "record" ? path[1] : name,
			};
		},
		recordProperty(recordType, property) {
			return { kind: "prop", caseType: recordType, property };
		},
		forDeviceRecords(type) {
			return bindings(type);
		},
		forRelation(relation) {
			return bindings(
				relation.kind === "subcase" || relation.kind === "any-relation"
					? (relation.ofCaseType ?? caseType)
					: caseType,
				tableId,
			);
		},
		forTable(id) {
			return bindings(caseType, id);
		},
		forRows(type) {
			return bindings(type);
		},
	};
}
const scope = bindings();
const printContext: QueryPrintContext = {
	typeContext: scope.typeContext,
	choiceValues: () => undefined,
	forDeviceRecords: () => printContext,
	forRelation: () => printContext,
	forTable: () => printContext,
	forRows: () => printContext,
	name: (_kind, id) => id,
	reference(term) {
		if (term.kind === "prop" && !term.via)
			return `#${term.caseType}/${term.property}`;
		return undefined;
	},
};
const printer = queryPrinter(printContext);

const previewModule = testUuid("authored-query-preview-module");
const previewColumn = testUuid("authored-query-preview-column");
const age = simpleSearchInputDef(testUuid("age"), "age", "Age", "text", "age");
const previewDoc = buildDoc({
	caseTypes: [
		{
			name: "Client",
			properties: [{ name: "age", data_type: "text", label: "Age" }],
		},
	],
	modules: [
		{
			uuid: previewModule,
			name: "Clients",
			caseType: "Client",
			caseListConfig: {
				...caseListConfig([]),
				columns: [
					calculatedColumn(
						previewColumn,
						"Calculated value",
						term(literal("")),
					),
				],
				listColumnOrder: [previewColumn],
				detailColumnOrder: [previewColumn],
				searchInputs: [age],
			},
		},
	],
});
const previewEnvironment = { doc: previewDoc, moduleUuid: previewModule };
const previewValueContext = previewExpressionContext(previewDoc, {
	entity: "module",
	uuid: previewModule,
	slot: "case_list_column_expression",
	member: { columnUuid: previewColumn },
});
const previewConditionContext = previewExpressionContext(previewDoc, {
	entity: "module",
	uuid: previewModule,
	slot: "search_input_required_when",
	member: { searchInputUuid: age.uuid },
});

it("executes shared blank operations and empty collections without special authoring forms", () => {
	const session = previewSessionValues(
		previewAsMe({ id: "worker", name: "Ada", email: "ada@example.org" }),
		webAppsDevice(),
	);
	for (const [source, expected] of [
		["is-blank('')", true],
		["is-blank(0)", false],
		["is-blank(false())", false],
		["is-blank(' ')", false],
		["all()", true],
		["any()", false],
	] as const) {
		expect(
			evaluatePreviewSearchPredicate(
				parseQueryPredicate(source, scope),
				previewConditionContext,
				previewEnvironment,
				[],
				session,
				new Map(),
			),
			source,
		).toBe(expected);
	}
	for (const [source, expected] of [
		["concat()", ""],
		["coalesce('', 'fallback')", "fallback"],
		["coalesce(0, 3)", "0"],
		["coalesce(false(), true())", "false"],
	] as const) {
		const value = parseQueryValue(source, scope);
		expect(
			evaluatePreviewSearchExpression(value, previewValueContext, session),
			source,
		).toBe(expected);
		expect(parseQueryValue(printer.value(value), scope)).toEqual(value);
	}
});

it("uses real division while preserving explicit integer division in existing expressions", () => {
	const session = previewSessionValues(
		previewAsMe({ id: "worker", name: "Ada", email: "ada@example.org" }),
		webAppsDevice(),
	);
	for (const source of [
		"5 div 2",
		"5.0 div 2",
		"-5.0 div -2",
		"number(5) div 2",
	]) {
		const value = parseQueryValue(source, scope);
		expect(
			evaluatePreviewSearchExpression(value, previewValueContext, session),
			source,
		).toBe("2.5");
		expect(parseQueryValue(printer.value(value), scope)).toEqual(value);
	}
	const integerDivision = parseQueryValue("quotient(5, 2)", scope);
	expect(
		evaluatePreviewSearchExpression(
			integerDivision,
			previewValueContext,
			session,
		),
	).toBe("2");
	expect(printer.value(integerDivision)).toBe("quotient(5, 2)");
	expect(() => parseQueryValue("quotient(5.0, 2)", scope)).toThrow(
		"integer operands",
	);
});

it("preserves operator precedence and switches the record scope for a related-record condition", () => {
	const result = parseQueryPredicate(
		"#case/age >= (12 + 3) * 2 and exists(children('Visit'), #case/completed = true())",
		scope,
	);
	expect(result).toMatchObject({
		kind: "and",
		clauses: [
			{
				kind: "gte",
				left: {
					kind: "term",
					term: { kind: "prop", caseType: "Client", property: "age" },
				},
				right: { kind: "arith", op: "*", left: { kind: "arith", op: "+" } },
			},
			{
				kind: "exists",
				via: { kind: "subcase", ofCaseType: "Visit" },
				where: {
					kind: "eq",
					left: {
						kind: "term",
						term: { caseType: "Visit", property: "completed" },
					},
				},
			},
		],
	});
});

it("runs authored Search calculations and conditions through the production Preview evaluator", () => {
	const session = previewSessionValues(
		previewAsMe({ id: "worker", name: "Ada", email: "ada@example.org" }),
		webAppsDevice(),
	);
	const calculation = parseQueryValue(
		"if(number(#search/age) >= 18, concat('Adult: ', session('username')), 'Child')",
		scope,
	);
	const condition = parseQueryPredicate(
		"number(#search/age) >= 18 and number(#search/age) <= 120",
		scope,
	);
	for (const [answer, label, allowed] of [
		["17", "Child", false],
		["18", "Adult: ada@example.org", true],
		["121", "Adult: ada@example.org", false],
	] as const) {
		const answers = new Map([["age", answer]]);
		expect(
			evaluatePreviewSearchPredicate(
				condition,
				previewConditionContext,
				previewEnvironment,
				[age],
				session,
				answers,
			),
		).toBe(allowed);
		expect(
			evaluatePreviewSearchExpression(
				calculation,
				previewValueContext,
				session,
				answers,
				[age],
			),
		).toBe(label);
	}
});

it("reads Boolean column results without turning literal values into conditions", () => {
	const source =
		"coalesce(switch(#case/age, '2', true(), any()), #case/age = '3', '03')";
	const column = {
		kind: "calculated",
		searchResultCalculation: { expression: source },
	};
	const options = { doc: previewDoc, currentCaseType: "Client" };
	const display = authoringValueScope(options, column, [
		"searchResultCalculation",
		"expression",
	]);
	const tree = parseQueryValue(source, display);
	const clientAge = term(prop("Client", "age"));
	expect(tree).toEqual(
		coalesce(
			switchExpr(
				clientAge,
				[switchCase(literal("2"), term(literal(true)))],
				matchNone(),
			),
			eq(clientAge, literal("3")),
			term(literal("03")),
		),
	);
	expect(parseQueryValue(queryPrinter(display).value(tree), display)).toEqual(
		tree,
	);
	const joined = `concat(string(${source}), ' items')`;
	const text = parseQueryValue(joined, display);
	expect(text).toEqual(
		concat(
			{ kind: "call", fn: "string", args: [tree] },
			term(literal(" items")),
		),
	);
	expect(parseQueryValue(queryPrinter(display).value(text), display)).toEqual(
		text,
	);
	const order = authoringValueScope(options, { expression: source }, [
		"expression",
	]);
	for (const formula of [
		source,
		`string(${source})`,
		`concat(${source}, ' items')`,
	])
		expect(() => parseQueryValue(formula, order), formula).toThrow(
			AuthoringInputError,
		);
	for (const formula of [
		`if(${joined} = '3 items', 'few', 'many')`,
		`switch(${joined}, '3 items', 'few', 'many')`,
		`string-length(${joined})`,
		`normalize-space(${source})`,
		`numeric(${source})`,
	])
		expect(() => parseQueryValue(formula, display), formula).toThrow(
			AuthoringInputError,
		);
});

it("keeps the node test reading of string and the value reading of concat in a record filter", () => {
	expect(parseQueryCaseNodeTest("string(true())", scope)).toEqual({
		kind: "call",
		fn: "string",
		args: [matchAll()],
	});
	expect(parseQueryCaseNodeTest("concat(true(), 'x')", scope)).toEqual(
		concat(term(literal(true)), term(literal("x"))),
	);
});

it("preserves authored values when a read result is submitted back as an edit", () => {
	const values = [
		"-12",
		"0.00000012",
		"9007199254740991",
		"true()",
		"cond(literal(true()), 'adult', 'child')",
		"boolean(literal(false()))",
		"null()",
		"literal('2026-09-12', 'date')",
		"literal('12:30:00', 'time')",
		"#Client/age + 2",
		"#Client/age - 2",
		"#Client/age * 2",
		"#Client/age div 2",
		"#Client/age mod 2",
		"today()",
		"now()",
		"here()",
		"acting-user()",
		"unowned()",
		"id-of('visit')",
		"date-add(today(), 30, 'day')",
		"date-add(today(), 2, search-value('months'), 'date')",
		"date('2026-09-12')",
		"datetime('2026-09-12T00:00:00Z')",
		"number('3.5')",
		"concat('Hello ', 'there')",
		"coalesce(#Client/phone, '')",
		"if(#Client/age >= 18, 'adult', 'child')",
		"switch(#Client/status, 'open', 1, 'closed', 2, 0)",
		"count(children('Visit'), #case/completed = true())",
		"count(ancestor(link('parent', 'Household'), 'host'))",
		"format-date(today(), 'iso')",
		"lookup('districts', 'name', #row/code = 'north')",
		"property('Client', 'case_name', ancestor('parent'))",
		"property('Client', 'village', reached('host', 'parent'))",
		"via(ancestor('parent'), #Household/case_name)",
		"session('userid')",
		"user('region')",
		"location('clinic')",
		"owner-location('district', 'Client')",
		"table-column('districts', 'name')",
		"table-column('districts', row-detail('code'))",
		"lookup('districts', value-at(value-with('name', 'language', 'fr'), 1), table-column('districts', row-detail('code')) = 'north')",
		"table-column('districts', value-detail(value-at('name', 2), 'language'))",
		"table-column('districts', value-with(value-at('name', 2), 'language', 'fr'))",
	];
	for (const source of values) {
		const parsed = parseQueryValue(source, scope);
		expect(parseQueryValue(printer.value(parsed), scope), source).toEqual(
			parsed,
		);
	}
	const conditions = [
		"#Client/age = 18",
		"#Client/age != 18",
		"#Client/age > 18",
		"#Client/age < 18",
		"#Client/age <= 18",
		"true()",
		"false()",
		"not(false())",
		"all(true(), true(), false())",
		"any(false(), true())",
		"in(#Client/status, 'open', 'closed')",
		"is-blank(#Client/phone)",
		"matches-pattern(#Client/code, '^[0-9]+$')",
		"between(#Client/age, 18, unbounded(), false(), true())",
		"between(#Client/age, unbounded(), 18)",
		"fuzzy(#Client/case_name, 'Ada')",
		"phonetic(#Client/case_name, 'Ada')",
		"selected-any(search-index-step('status[1]'), 'ok')",
		`selected-any(search-index-step("child::status[@id = 'A B'][2]"), 'ok')`,
		"phonetic(search-index-key('family_name'), 19)",
		"selected-any(search-index-key('status'), server-number('19'))",
		"search-selected-all(search-index-key('status'), server-number('19.0'))",
		"not(phonetic(search-index-key('family_name'), ''))",
		"fuzzy-date(#Client/birth_date, '2000-01-01')",
		"starts-with(#Client/case_name, 'Ad')",
		"selected-any(#Client/tags, 'urgent', 'new')",
		"selected-all(#Client/tags, 'urgent', 'new')",
		"within-distance(#Client/location, '1.0 2.0', 10, 'km')",
		"exists(children('Visit'))",
		"missing(related('Referral', 'host'), #case/status = 'open')",
		"exists(self(), #Client/age >= 18)",
	];
	for (const source of conditions) {
		const parsed = parseQueryPredicate(source, scope);
		expect(
			parseQueryPredicate(printer.predicate(parsed), scope),
			source,
		).toEqual(parsed);
	}
});

it("spells a reached read as the links it walks to whatever record each reaches", () => {
	const reached = parseQueryValue(
		"property('Client', 'village', reached('host', 'parent'))",
		scope,
	);
	expect(reached).toEqual({
		kind: "term",
		term: {
			kind: "prop",
			caseType: "Client",
			property: "village",
			via: {
				kind: "ancestor",
				via: [{ identifier: "host" }, { identifier: "parent" }],
			},
			readReached: true,
		},
	});
	expect(() => parseQueryPredicate("exists(reached('parent'))", scope)).toThrow(
		/reached\(\) names the links one property\(\) reads through/,
	);
	expect(() =>
		parseQueryValue("property('Visit', 'village', reached('parent'))", scope),
	).toThrow(/starts from Client, not Visit/);
});

it("keeps literal punctuation and backslashes distinct from executable references", () => {
	for (const text of [
		"Hello #form/name",
		'Ada\'s "hello"',
		"C:\\forms\\#case\\{{name}}",
		"\n\t",
	]) {
		const parsed = parseQueryValue(
			`literal(${quoteAuthoringLiteral(text)})`,
			scope,
		);
		expect(parsed).toEqual({
			kind: "term",
			term: { kind: "literal", value: text },
		});
		expect(parseQueryValue(printer.value(parsed), scope)).toEqual(parsed);
	}
});

it("round-trips the current selected case ID and native row-presence guards", () => {
	expect(parseQueryPredicate("string(#form/name) = ''", scope)).toMatchObject({
		kind: "eq",
		left: { kind: "call", fn: "string" },
	});
	expect(
		parseQueryPredicate("string-is-blank(#form/name)", scope),
	).toMatchObject({
		kind: "is-blank",
		spelling: "string-equals-empty",
	});
	for (const source of [
		"selected-case-row-id() = 'sample-1'",
		"string('owner') != '' and selected-case-row-id() = 'sample-1'",
		"not(node-is-blank(#form/name))",
		"not(string-is-blank(#form/name))",
	]) {
		const parsed = parseQueryPredicate(source, scope);
		expect(parseQueryPredicate(printer.predicate(parsed), scope)).toEqual(
			parsed,
		);
	}
});

it.each([
	"count(#search/age) > 0",
	"not(all(count(#search/age), contains(#search/age, 'a'), contains(#search/age, 'b')))",
	"if(count(#search/age), true(), false())",
	"if(string-length('a'), true(), false())",
	"if(false(), count(search-answers('unavailable', 'inline')) > 0, true())",
	"true() or count(search-answers('unavailable-all', '', search-answer-name() = 'village')) > 0",
	"string-length('a') and true()",
	"join('', '0', '2') + 1 = 3",
	"-join('', '0', '2') = -2",
	"contains(substring-before('North-Clinic', '-'), 'or')",
	"text-starts-with(lower-case('NORTH'), 'no')",
	"boolean(string-length('North'))",
	"if(matches-pattern(session('username'), '^a'), #case/village = 'north', #case/village = 'south')",
	"matches-pattern(session('username'), concat('^', #search/prefix))",
	"matches-pattern(session('username'), literal(5))",
	"matches-pattern(session('username'), literal(5, 'int'))",
])("round-trips the worker's Search condition %s", (source) => {
	const condition = parseQueryPredicate(source, scope);
	expect(parseQueryPredicate(printer.predicate(condition), scope)).toEqual(
		condition,
	);
});

const clientRow = eq(
	{ kind: "case-row-type" },
	{ kind: "case-type", caseType: "Client" },
);
const agePosition = count(term({ kind: "input", searchInputUuid: age.uuid }));

function restoredCondition(
	nodes: Expression,
	slot: SearchInputScreenPredicateSlot = "required",
) {
	const when = gt(count(nodes), literal(0));
	const phone = simpleSearchInputDef(
		testUuid("phone"),
		"phone",
		"Phone",
		"text",
		"phone",
		slot === "required"
			? { required: { when } }
			: { validation: { rule: when } },
	);
	const doc = buildDoc({
		caseTypes: [
			{
				name: "Client",
				properties: [
					{ name: "age", data_type: "text", label: "Age" },
					{ name: "phone", data_type: "text", label: "Phone" },
				],
			},
		],
		modules: [
			{
				uuid: previewModule,
				name: "Clients",
				caseType: "Client",
				caseListConfig: {
					...caseListConfig([{ field: "age", header: "Age" }]),
					searchInputs: [age, phone],
				},
			},
		],
	});
	const ref = {
		entity: "module",
		uuid: previewModule,
		slot:
			slot === "required"
				? "search_input_required_when"
				: "search_input_validation_rule",
		member: { searchInputUuid: phone.uuid },
	} as const;
	const context = slotContext(doc, ref, new Map());
	const bindings = recordSlotScope(doc, ref, new Map());
	if (!context || !bindings) throw new Error("Missing Search condition.");
	return { doc, ref, when, context, bindings };
}

it.each([
	["device-records(count(#search/age))", false, false],
	["cases('Client', count(#search/age))", true, false],
	["device-record-at('Client', 2, count(#search/age))", true, true],
] as const)(
	"round-trips a counted Search answer as a restored-case position in %s",
	(selection, typed, positioned) => {
		const { doc, ref, when, context, bindings } = restoredCondition({
			kind: "cases",
			source: "casedb",
			...(positioned && { restoredPosition: 2 }),
			where: typed ? [clientRow, agePosition] : [agePosition],
		});
		expect(checkExpression(when, context).errors).toEqual([]);
		expect(checkExpression(agePosition, context).errors).not.toEqual([]);
		expect(recordDialectRoundTrip(doc, ref, when, new Map())).toBeUndefined();
		const text = `(count(${selection}) > 0)`;
		expect(queryPrinter(bindings).predicate(when)).toBe(text);
		expect(parseQueryPredicate(text, bindings)).toEqual(when);
	},
);

const restoredAge: Expression = {
	kind: "project",
	of: { kind: "cases", source: "casedb", first: true, where: [clientRow] },
	value: { kind: "prop", caseType: "Client", property: "age" },
};

it.each([2, 6])(
	"binds each Search answer once through %i nested numeric position tests",
	(depth) => {
		const { doc, ref, bindings } = restoredCondition(restoredAge);
		let position = "1";
		let switched = "count(#search/age)";
		let nested = "count(#search/age)";
		for (let index = 0; index < depth; index++) {
			position = `if(numeric(${position}) > count(#search/age), 1, 2)`;
			switched = `switch(numeric(${switched}), 1, 2, 3)`;
			nested = `if(count(device-records(${nested})) > 0, 1, 2)`;
		}
		// Count actual resolution in the editor and the reader's reparse.
		// Each numeric branch makes the condition reading try again as a
		// value. Reopening nested compilers would double the innermost reads.
		const references = vi.spyOn(AuthoringScope.prototype, "reference");
		const rows = vi.spyOn(AuthoringScope.prototype, "forDeviceRecords");
		try {
			for (const [selection, answers] of [
				[`device-records(${position})`, depth],
				[`cases('Client', ${position})`, depth],
				[`device-record-at(1, ${position})`, depth],
				[
					`row-value(device-record-at(1), stored-property('phone'), ${position})`,
					depth,
				],
				[`device-records(${switched})`, 1],
				[`device-records(${nested})`, 1],
			] as const) {
				references.mockClear();
				rows.mockClear();
				const rule = parseQueryPredicate(`count(${selection}) > 0`, bindings);
				expect(references, selection).toHaveBeenCalledTimes(answers);
				if (selection === `device-records(${nested})`)
					expect(rows).toHaveBeenCalledTimes(depth + 1);
				references.mockClear();
				expect(
					recordDialectRoundTrip(doc, ref, rule, new Map()),
					selection,
				).toBeUndefined();
				const reads = references.mock.calls.filter(
					([namespace]) => typeof namespace === "string",
				);
				expect(reads, selection).toHaveLength(answers);
			}
		} finally {
			rows.mockRestore();
			references.mockRestore();
		}
	},
);

function checkRestoredProjection(
	nodes: Expression,
	source: string,
	slot: SearchInputScreenPredicateSlot = "required",
) {
	const { doc, ref, when, context, bindings } = restoredCondition(nodes, slot);
	expect(checkExpression(when, context).errors).toEqual([]);
	expect(recordDialectRoundTrip(doc, ref, when, new Map())).toBeUndefined();
	const text = `(count(${source}) > 0)`;
	expect(queryPrinter(bindings).predicate(when)).toBe(text);
	expect(parseQueryPredicate(text, bindings)).toEqual(when);
}

it.each([true, false])(
	"round-trips literal(%s()) as text and refuses it as a restored property filter",
	(value) => {
		const source = "row-value(device-record-at('Client', 1), #case/age";
		const { doc, ref, when, context, bindings } = restoredCondition({
			kind: "filtered-nodes",
			of: restoredAge,
			where: [term(literal(value))],
		});
		const text = `(count(${source}, literal(${value}()))) > 0)`;
		expect(queryPrinter(bindings).predicate(when)).toBe(text);
		expect(parseQueryPredicate(text, bindings)).toEqual(when);
		expect(recordDialectRoundTrip(doc, ref, when, new Map())).toBeUndefined();
		expect(checkExpression(when, context).errors).toMatchObject([
			{
				code: "expected-value",
				path: ["left", "count", "via", "filtered-nodes", "where", 0],
			},
		]);
		checkRestoredProjection(
			{
				kind: "filtered-nodes",
				of: restoredAge,
				where: [value ? { kind: "match-all" } : { kind: "match-none" }],
			},
			`${source}, ${value}())`,
		);
		checkRestoredProjection(
			{
				kind: "filtered-nodes",
				of: restoredAge,
				where: [eq({ kind: "choice-row-node" }, literal(value))],
			},
			`${source}, (choice-value() = literal(${value}())))`,
			"validation",
		);
	},
);

it.each([
	["device-record-at('Client', 1), #case/age, choice-value()", 0],
	["device-record-at(1), stored-property('date_opened'), 1, choice-value()", 1],
	[
		"device-record-at(1), linked-record-id('parent'), record-attribute('relationship')",
		0,
	],
	[
		"cases('Client'), #case/age, choice-value() = '17', stored-property('ward')",
		1,
	],
] as const)(
	"identifies the filter that needs a condition or position in row-value(%s)",
	(args, index) => {
		const { context, bindings } = restoredCondition(restoredAge, "validation");
		const rule = parseQueryPredicate(`count(row-value(${args})) > 0`, bindings);
		expect(checkExpression(rule, context).errors).toMatchObject([
			{
				code: "expected-value",
				path: ["left", "count", "via", "filtered-nodes", "where", index],
			},
		]);
	},
);

it.each([
	["if(#search/age = '17', 1, session('drift'))", ["if", "else"]],
	["if(#search/age = '17', session('drift'), 1)", ["if", "then"]],
	["switch(#search/age, '17', 1, session('drift'))", ["switch", "fallback"]],
	[
		"switch(#search/age, '17', session('drift'), 1)",
		["switch", "cases", 0, "then"],
	],
	["coalesce(numeric(#search/age), session('drift'))", ["values", 1]],
	["cond(#search/age = '17', 1, session('drift'))", ["call", "args", 2]],
	["cond(#search/age = '17', session('drift'), 1)", ["call", "args", 1]],
	["coalesce(int(#search/age), session('drift'))", ["values", 1]],
	["coalesce(session('drift'), numeric(#search/age))", ["values", 0]],
	[
		"coalesce(if(#search/age = '17', count(#search/age), null()), session('drift'))",
		["values", 1],
	],
	[
		"coalesce(switch(#search/age, '17', 1, numeric(#search/age)), session('drift'))",
		["values", 1],
	],
	[
		"coalesce(coalesce(numeric(#search/age), null()), session('drift'))",
		["values", 1],
	],
	[
		"if(#search/age = '17', 1, coalesce(numeric(#search/age), session('drift')))",
		["if", "else", "values", 1],
	],
] as const)(
	"requires a numeric conversion on the text branch of a restored filter in %s",
	(filter, branch) => {
		const { context, bindings } = restoredCondition(restoredAge, "validation");
		for (const [prefix, kind] of [
			["device-records(", "cases"],
			[
				"row-value(device-record-at('Client', 1), #case/age, ",
				"filtered-nodes",
			],
		] as const) {
			const rule = (test: string) =>
				parseQueryPredicate(`count(${prefix}${test})) > 0`, bindings);
			expect(checkExpression(rule(filter), context).errors).toMatchObject([
				{
					code: "expected-value",
					path: ["left", "count", "via", kind, "where", 0, ...branch],
				},
			]);
			const numeric = rule(
				filter.replace("session('drift')", "numeric(session('drift'))"),
			);
			expect(checkExpression(numeric, context).errors).toEqual([]);
			const text = queryPrinter(bindings).predicate(numeric);
			expect(parseQueryPredicate(text, bindings)).toEqual(numeric);
		}
	},
);

it.each([
	"if(false(), session('drift'), 1)",
	"switch('17', '16', session('drift'), 1)",
	"coalesce(1, session('drift'))",
	"coalesce(if(#search/age = '17', null(), 1), 2)",
	"coalesce(if(#search/age = '17', count(#search/age), 1), session('drift'))",
	"coalesce(switch(#search/age, '17', 1, 2), session('drift'))",
	"coalesce(coalesce(numeric(#search/age), 0), session('drift'))",
	"coalesce(contains(#search/age, 'x'), null())",
	"coalesce(ends-with(#search/age, '7'), null())",
	"coalesce(string-length(#search/age), session('drift'))",
	"coalesce(count-selected(#search/age), session('drift'))",
	"coalesce(position(), session('drift'))",
	"coalesce(pi(), null())",
])("keeps a restored filter when Core skips the fallback in %s", (filter) => {
	const { context, bindings } = restoredCondition(restoredAge);
	for (const nodes of [
		`device-records(${filter})`,
		`row-value(cases('Client'), #case/age, ${filter})`,
	]) {
		const rule = parseQueryPredicate(`count(${nodes}) > 0`, bindings);
		expect(checkExpression(rule, context).errors).toEqual([]);
	}
});

it.each([
	["count(#search/age)", [agePosition], "required"],
	[
		"(choice-value() = '17'), count(#search/age)",
		[eq({ kind: "choice-row-node" }, literal("17")), agePosition],
		"validation",
	],
] as const)(
	"round-trips a counted Search answer as a restored-property position in %s",
	(filters, where, slot) => {
		checkRestoredProjection(
			{
				kind: "filtered-nodes",
				of: restoredAge,
				where: [where[0], ...where.slice(1)],
			},
			`row-value(device-record-at('Client', 1), #case/age, ${filters})`,
			slot,
		);
	},
);

it.each([
	["device-records()", false],
	["cases('Client')", true],
] as const)("keeps an untyped standard property on %s", (rows, typed) => {
	const projection: Expression = {
		kind: "project",
		of: { kind: "cases", source: "casedb", where: typed ? [clientRow] : [] },
		value: { kind: "prop", property: "case_name" },
	};
	const args = `${rows}, record-property('case_name')`;
	checkRestoredProjection(projection, `row-value(${args})`);
	checkRestoredProjection(
		{ kind: "filtered-nodes", of: projection, where: [term(literal(1))] },
		`row-value(${args}, 1)`,
	);
});

it("keeps the owner, current value and nested rows distinct in restored property filters", () => {
	const ward = { kind: "restored-property", name: "ward" } as const;
	const inner = count({
		kind: "cases",
		source: "casedb",
		where: [eq(ward, literal("east"))],
	});
	checkRestoredProjection(
		{
			kind: "filtered-nodes",
			of: {
				kind: "project",
				of: { kind: "cases", source: "casedb", first: true, where: [] },
				value: { kind: "restored-property", name: "phone" },
			},
			where: [
				eq({ kind: "choice-row-node" }, literal("")),
				eq(
					{
						kind: "restored-property",
						name: "case_type",
						attribute: true,
						parentRow: true,
					},
					literal("person"),
				),
				eq({ ...ward, parentRow: true }, literal("north")),
				gt(inner, literal(0)),
				agePosition,
			],
		},
		[
			"row-value(device-record-at(1), stored-property('phone')",
			"(choice-value() = '')",
			"(record-attribute('case_type') = 'person')",
			"(stored-property('ward') = 'north')",
			"(count(device-records((stored-property('ward') = 'east'))) > 0)",
			"count(#search/age))",
		].join(", "),
		"validation",
	);
	expect(() =>
		printer.value({
			kind: "filtered-nodes",
			of: restoredAge,
			where: [eq(ward, literal("east"))],
		}),
	).toThrow("This property needs its own restored case.");
});

it("keeps the target type and relationship on restored link filters", () => {
	const link = "row-value(device-record-at(1), linked-record-id('parent')";
	checkRestoredProjection(
		{
			kind: "filtered-nodes",
			of: {
				kind: "project",
				of: { kind: "cases", source: "casedb", first: true, where: [] },
				value: { kind: "case-index", identifier: "parent" },
			},
			where: [
				eq(
					{ kind: "choice-row-node", detail: "record-type" },
					literal("household"),
				),
				eq(
					{ kind: "choice-row-node", detail: "relationship" },
					literal("child"),
				),
				agePosition,
			],
		},
		[
			link,
			"(record-attribute('case_type') = 'household')",
			"(record-attribute('relationship') = 'child')",
			"count(#search/age))",
		].join(", "),
	);
	const { bindings } = restoredCondition(restoredAge);
	expect(() =>
		parseQueryValue(`${link}, stored-property('ward') = 'east')`, bindings),
	).toThrow("A link filter can read the case_type or relationship attribute.");
});

it.each([
	["table-rows('Districts')", "#row/code"],
	["search-results('matches')", "record-id()"],
] as const)("refuses restored property filters on %s", (rows, property) => {
	const args = `${rows}, ${property}`;
	const plain = parseQueryValue(`row-value(${args})`, scope);
	expect(plain.kind).toBe("project");
	expect(parseQueryValue(printer.value(plain), scope)).toEqual(plain);
	expect(() => parseQueryValue(`row-value(${args}, 1)`, scope)).toThrow(
		"Only restored cases can take property filters",
	);
	expect(() =>
		printer.value({
			kind: "filtered-nodes",
			of: plain,
			where: [agePosition],
		}),
	).toThrow("The saved filter has no record value spelling.");
});

it.each([
	"'age'",
	"#search/age",
	"listed-case-property('age', 'Client')",
	"property('Client', 'case_name', ancestor('parent'))",
])("refuses invalid restored property paths such as %s", (property) => {
	expect(() =>
		parseQueryValue(`row-value(cases('Client'), ${property}, 1)`, scope),
	).toThrow("Choose a property, attribute or link on the restored case");
});

it("keeps a written pattern with both quotes distinct from a calculation", () => {
	for (const pattern of [
		`^['"]`,
		`'"`,
		parseQueryValue(`concat('^[', "'", '"]')`, scope),
		parseQueryValue(`concat('', "'", '"')`, scope),
		parseQueryValue("concat('^a')", scope),
		parseQueryValue("#search/pattern", scope),
	]) {
		const rule: Expression = {
			kind: "matches-pattern",
			left: parseQueryValue("session('username')", scope),
			pattern,
		};
		expect(parseQueryPredicate(printer.predicate(rule), scope)).toEqual(rule);
	}
});

it("round-trips positional counts on the worker's session context", () => {
	const source =
		"count(device-context-values(choice-value() != '', position() <= 2))";
	const calculated = parseQueryValue(source, scope);
	expect(parseQueryValue(printer.value(calculated), scope)).toEqual(calculated);
});

it.each([
	"count(search-answers())",
	"count(search-answers('fields', search-answer-name() != 'district', position() = 1))",
	"join(' ', search-answers('legacy', choice-value() != ''))",
	"count(search-answers('all'))",
	"count(search-answers('legacy-all'))",
])("keeps the supplied Search answers in %s", (source) => {
	const calculated = parseQueryValue(source, scope);
	expect(parseQueryValue(printer.value(calculated), scope)).toEqual(calculated);
});

it("keeps the earlier Search identity through a menu rename and a child check edit", () => {
	const source = PLATFORM_FEATURE_FIXTURES["earlier-search-answers"].with();
	const ref = {
		entity: "module",
		uuid: FIXTURE_MODULE,
		slot: "search_input_validation_rule",
		member: { searchInputUuid: FIXTURE_INPUT },
	} as const;
	const initial = recordSlotScope(source, ref, new Map());
	if (!initial) throw new Error("Missing child Search.");
	const condition = parseQueryPredicate(
		"count(search-answers('earlier', 'Households')) > 0 and #search/households/cohort = #search/dob",
		initial,
	);
	const parent = source.modules[FIXTURE_MODULE].parentCaseModuleUuid;
	if (!parent) throw new Error("Missing household.");
	const renamed = editDoc(source, (draft) => {
		draft.modules[parent] = {
			...draft.modules[parent],
			name: "Families",
			id: "families",
		};
	});
	const updated = recordSlotScope(renamed, ref, new Map());
	if (!updated) throw new Error("Missing renamed Search.");
	const text = queryPrinter(updated).predicate(condition);
	expect(text).toContain("search-answers('earlier', 'Families')");
	expect(text).toContain("#search/families/cohort");
	expect(text).toContain("#search/dob");
	expect(parseQueryPredicate(text, updated)).toEqual(condition);
	expect(
		recordDialectRoundTrip(renamed, ref, condition, new Map()),
	).toBeUndefined();
});

/** A value the device works out in a record rule, outside any search. */
const deviceRecordValue = {
	ruleSet: "record",
	nodeTest: false,
	serverSearch: false,
	serverOnly: false,
} as const;

it("reads Core's math functions as record expressions, which the admission table holds in a calculated column", () => {
	// Core evaluates `sin` in every expression it runs
	// (`ASTNodeFunctionCall.buildFuncExpr`), and a case list's calculated
	// column shows it on the restored value
	// (`proof/webapps/test_tiles.py::test_case_views_evaluate_numeric_functions_on_the_restored_case_value`).
	// The dialect names no slot; each slot's cell decides where it stands.
	const calculated = parseQueryValue("sin(1)", scope);
	expect(calculated).toMatchObject({ kind: "call", fn: "sin" });
	expect(parseQueryValue(printer.value(calculated), scope)).toEqual(calculated);
	expect(
		held(callCell("sin", "case_list_column_expression", deviceRecordValue)),
	).toBe(true);
});

it("identifies unsupported record functions without mistaking their arguments for literals", () => {
	// A prompt check runs replace in Core. Other device record rules
	// remain subject to their own function tables.
	expect(
		(Object.keys(SITE_FACTS) as ExpressionSite[]).filter(
			(site) =>
				SITE_FACTS[site].ruleSet === "record" &&
				held(siteCallCell("replace", site, deviceRecordValue)),
		),
	).toEqual(["search-prompt-check"]);
	// A stored function is read at the table's arity wherever it is
	// written; the checker refuses it where its cell does, as on every other
	// surface (`functionDialect.test.ts`).
	expect(
		parseQueryValue("concat(replace('Ada', 'A', 'B'), ' Ada')", scope),
	).toMatchObject({
		kind: "concat",
		parts: [{ kind: "call", fn: "replace" }, expect.anything()],
	});
	for (const [source, name, parse] of [
		["regex('Ada', 'A')", "regex", parseQueryPredicate],
	] as const) {
		try {
			parse(source, scope);
			throw new Error("Unsupported function was accepted");
		} catch (error) {
			expect(error).toBeInstanceOf(AuthoringInputError);
			expect((error as Error).message).toContain(`${name}()`);
			expect((error as Error).message).toMatch(
				/form expressions.*not record expressions/,
			);
		}
	}
	const lengthRule = parseQueryPredicate(
		"string-length(external-user('group')) > 0",
		scope,
	);
	expect(parseQueryPredicate(printer.predicate(lengthRule), scope)).toEqual(
		lengthRule,
	);
	// Supported replacements still execute through the production runtime.
	const session = previewSessionValues(
		previewAsMe({ id: "worker", name: "Ada", email: "ada@example.org" }),
		webAppsDevice(),
	);
	expect(
		evaluatePreviewSearchExpression(
			parseQueryValue("concat(2, ' attendees')", scope),
			previewValueContext,
			session,
		),
	).toBe("2 attendees");
	expect(
		evaluatePreviewSearchPredicate(
			parseQueryPredicate("not(is-blank(session('userid')))", scope),
			previewConditionContext,
			previewEnvironment,
			[],
			session,
			new Map(),
		),
	).toBe(true);
	expect(() => parseQueryValue("nonexistent(1)", scope)).toThrow(
		/Unknown.*nonexistent/,
	);
	expect(() => parseQueryPredicate("today()", scope)).toThrow(
		/today\(\).*condition/,
	);
	// Literal-only arguments retain their own diagnostic rather than a false
	// unsupported-function claim for an admitted expression.
	expect(() =>
		parseQueryValue("format-date(today(), #form/pattern)", scope),
	).toThrow(/literal/);
});

it("reads the current case's children only as a count and keeps multiplication separate", () => {
	const value = parseQueryValue("2 * count(*)", scope);
	expect(value).toMatchObject({
		kind: "arith",
		op: "*",
		right: {
			kind: "count",
			via: { term: { kind: "choice-row-node", detail: "children" } },
		},
	});
	expect(parseQueryValue(printer.value(value), scope)).toEqual(value);
	for (const expression of [
		"*",
		"count(@*)",
		"count(*, 1)",
		"count(foo)",
		"sum(*)",
	])
		expect(() => parseQueryValue(expression, scope)).toThrow();
});

it("rejects unresolved paths, incomplete syntax, and unsupported calls instead of storing opaque text", () => {
	for (const source of [
		"age >= 18",
		"../age >= 18",
		"/data/age >= 18",
		"#Client/age >=",
		"# form/age",
	]) {
		expect(() => parseAuthoringExpression(source), source).toThrow();
	}
	for (const source of [
		"today(2)",
		"switch(1, 2, 3)",
		"date-add(today(), 1, 'fortnight')",
		"lookup('a', 'b')",
		"nonexistent(1)",
		"process.exit()",
		"count(children(unbounded('Visit')))",
	]) {
		expect(() => parseQueryValue(source, scope), source).toThrow();
	}
	for (const source of [
		"between(#case/age, unbounded(18), 65)",
		"between(#case/age, 18, unbounded(65))",
	])
		expect(() => parseQueryPredicate(source, scope)).toThrow(
			AuthoringInputError,
		);
	expect(() =>
		parseQueryPredicate(
			"within-distance(#Client/location, '1 2', -1, 'km')",
			scope,
		),
	).toThrow();
	expect(() =>
		parseQueryPredicate("when-provided(#Client/age, true())", scope),
	).toThrow("Search answer");
});

it("reads back every widened record arm by the call shape it parses from", () => {
	const values = [
		"record-type()",
		"date(19000)",
		"date(-1)",
		"date(#Client/day_count)",
		"datetime(literal(19000.5, 'decimal'))",
	];
	for (const source of values) {
		const parsed = parseQueryValue(source, scope);
		expect(parseQueryValue(printer.value(parsed), scope), source).toEqual(
			parsed,
		);
	}
	const conditions = [
		"count(device-records(record-type() = 'Client')) > 1",
		"count(cases('Client')) > 1",
		"record-type() = 'visit'",
		"record-type() != 'visit'",
		"record-type() = literal('visit')",
		"in(record-type(), 'visit', 'referral')",
		"#Client/closed_on >= datetime('2026-01-01')",
		"not(#Client/closed_on < datetime('2026-01-01'))",
		"selected-any(#Client/tags, 'a', #search/tags)",
		"selected-all(#Client/tags, #search/tags)",
		"selected-any(#Client/tags, concat('a', 'b'), concat(#search/tags, ' b'))",
		"within-distance(#Client/location, #search/here, #search/radius, 'meters')",
		"within-distance(#Client/location, '1 2', 10, #search/unit)",
		"within-distance(#Client/location, '1 2', 10, literal('parsecs'))",
		"within-distance(#Client/location, '1 2', literal(10, 'int'), 'yards')",
		...DISTANCE_UNITS.map(
			(unit) => `within-distance(#Client/location, '1 2', 3, '${unit}')`,
		),
		"if(#user/role = 'supervisor', true(), #Client/owner_id = session('userid'))",
		"if(session('username') = 'ada', #Client/age > 1, not(#Client/age > 1))",
		"switch(session('username'), 'ada', #Client/age > 1, 'bo', false(), true())",
	];
	for (const source of conditions) {
		const parsed = parseQueryPredicate(source, scope);
		expect(
			parseQueryPredicate(printer.predicate(parsed), scope),
			source,
		).toEqual(parsed);
	}
});

it("stores a quoted name opposite record-type() as a record type, and keeps lists of values literal", () => {
	expect(parseQueryPredicate("record-type() = 'visit'", scope)).toEqual({
		kind: "eq",
		left: { kind: "term", term: { kind: "case-row-type" } },
		right: { kind: "term", term: { kind: "case-type", caseType: "visit" } },
	});
	expect(parseQueryPredicate("'visit' != record-type()", scope)).toMatchObject({
		left: { kind: "term", term: { kind: "case-type", caseType: "visit" } },
	});
	const text = parseQueryPredicate("record-type() = literal('visit')", scope);
	expect(text).toMatchObject({
		right: { kind: "term", term: { kind: "literal", value: "visit" } },
	});
	expect(printer.predicate(text)).toBe("(record-type() = literal('visit'))");
	expect(
		parseQueryPredicate("in(record-type(), 'visit', 'referral')", scope),
	).toMatchObject({
		values: [
			{ kind: "literal", value: "visit" },
			{ kind: "literal", value: "referral" },
		],
	});
});

it("reads list(...) as a list of values, each argument a value, and prints it back the same", () => {
	const parsed = parseQueryPredicate(
		"#Client/region = list('north', #search/region, 3)",
		scope,
	);
	expect(parsed).toEqual({
		kind: "eq",
		left: {
			kind: "term",
			term: { kind: "prop", caseType: "Client", property: "region" },
		},
		right: {
			kind: "value-list",
			items: [
				{ kind: "term", term: { kind: "literal", value: "north" } },
				{
					kind: "term",
					term: {
						kind: "input",
						searchInputUuid: identity("search", "region"),
					},
				},
				{ kind: "term", term: { kind: "literal", value: 3 } },
			],
		},
	});
	expect(parseQueryPredicate(printer.predicate(parsed), scope)).toEqual(parsed);
	// A quoted name in a list compared with record-type() stays the text it
	// spells, as every value does.
	const types = parseQueryPredicate(
		"record-type() != list('visit', 'referral')",
		scope,
	);
	expect(types).toMatchObject({
		right: {
			kind: "value-list",
			items: [
				{ kind: "term", term: { kind: "literal", value: "visit" } },
				{ kind: "term", term: { kind: "literal", value: "referral" } },
			],
		},
	});
	expect(printer.predicate(types)).toBe(
		"(record-type() != list('visit', 'referral'))",
	);
	expect(parseQueryPredicate(printer.predicate(types), scope)).toEqual(types);
	expect(() => parseQueryValue("list()", scope)).toThrow(
		new AuthoringInputError("list() needs 1 or more arguments; received 0."),
	);
});

it("round-trips empty, typed and scalar terms in the record editor", () => {
	for (const source of [
		"#Client/region = search-terms()",
		"#Client/region = search-terms(search-json('1e-3'), search-json('-0.0'), true(), 'north')",
		`#Client/region = search-value(search-json('{"value":"north"}'))`,
		"#Client/region > search-value(false())",
	]) {
		const parsed = parseQueryPredicate(source, scope);
		expect(parseQueryPredicate(printer.predicate(parsed), scope)).toEqual(
			parsed,
		);
	}
	expect(() => parseQueryValue("search-json('invalid')", scope)).toThrow(
		"Enter a valid Search JSON value.",
	);
});

it("preserves native child-case threshold spelling and calculations in the record editor", () => {
	for (const source of [
		"search-count-compare(count(children()), 'gte', 'number', '1.0', 'saved')",
		"search-count-compare(count(children()), 'lt', 'quoted', ' +١ ', 'saved')",
		"search-count-compare(count(children()), 'eq', 'quoted', concat('+', #search/region))",
	]) {
		const parsed = parseQueryPredicate(source, scope);
		expect(parseQueryPredicate(printer.predicate(parsed), scope)).toEqual(
			parsed,
		);
	}
});

it("takes a value as a distance, a unit and a selected choice, and refuses a unit CommCare doesn't know", () => {
	expect(
		parseQueryPredicate(
			"within-distance(#Client/location, '1 2', #search/radius, 'km')",
			scope,
		),
	).toMatchObject({
		distance: { kind: "term", term: { kind: "input" } },
		unit: "kilometers",
	});
	expect(
		parseQueryPredicate("selected-any(#Client/tags, 'a', #search/tags)", scope),
	).toMatchObject({
		values: [
			{ kind: "literal", value: "a" },
			{ kind: "term", term: { kind: "input" } },
		],
	});
	expect(() =>
		parseQueryPredicate(
			"within-distance(#Client/location, '1 2', 10, 'parsecs')",
			scope,
		),
	).toThrow(
		"CommCare doesn't measure distance in parsecs. Use one of miles, yards, feet, inch, kilometers, meters, centimeters, millimeters, nauticalmiles.",
	);
	expect(() => parseQueryPredicate("record-type()", scope)).toThrow(
		/record-type\(\).*condition/,
	);
});

const choices = testUuid("visit-codes");
const one = testUuid("visit-one");
const two = testUuid("visit-two");
const confirmed = testUuid("visit-confirmed");

function visitFixture(firstValue = "1", confirmedValue = "true") {
	const formUuid = testUuid("visit");
	const doc = buildDoc({
		caseTypes: [{ name: "visit", properties: [] }],
		modules: [
			{
				name: "Visits",
				forms: [
					{
						uuid: formUuid,
						name: "Visit",
						type: "survey",
						fields: [
							{
								uuid: choices,
								id: "codes",
								kind: "multi_select",
								options: [
									{ uuid: two, value: "2", label: "Two" },
									{ uuid: one, value: firstValue, label: "One" },
									{
										uuid: confirmed,
										value: confirmedValue,
										label: "Confirmed",
									},
								],
							},
							{ id: "note", kind: "text" },
						],
					},
				],
			},
		],
	});
	return { doc, formUuid, scope: new AuthoringScope({ doc, formUuid }) };
}

it("reads nested Save to Case membership tests back with their field and choice identities", () => {
	const { scope } = visitFixture();
	const field = `field('${choices}', 'absolute')`;
	const source = `if(selected-any(${field}, '1'), 'A', if(selected-any(${field}, '2'), 'B', 'C'))`;
	const parsed = parseQueryValue(source, scope);
	const membership = (option: typeof one): Expression => ({
		kind: "multi-select-contains",
		property: term({ kind: "field", uuid: choices, spelling: "absolute" }),
		quantifier: "any",
		values: [{ kind: "choice", field: choices, options: [option] }],
	});
	expect(parsed).toEqual(
		ifExpr(
			membership(one),
			term(literal("A")),
			ifExpr(membership(two), term(literal("B")), term(literal("C"))),
		),
	);
	expect(inferRecordQuery(parsed, scope.typeContext).errors).toEqual([]);
	expect(queryPrinter(scope).value(parsed)).toBe(source);
});

it("binds exact choice text and preserves other spacing across membership and equality", () => {
	const { scope } = visitFixture();
	const source = "selected-all(#form/codes, '1', '2', '1  2', 'other')";
	const parsed = parseQueryPredicate(source, scope);
	expect(parsed).toEqual({
		kind: "multi-select-contains",
		property: term({ kind: "field", uuid: choices }),
		quantifier: "all",
		values: [
			{ kind: "choice", field: choices, options: [one] },
			{ kind: "choice", field: choices, options: [two] },
			literal("1  2"),
			literal("other"),
		],
	});
	expect(queryPrinter(scope).predicate(parsed)).toBe(source);
	for (const text of [" 1", "1 ", "1  2", "1\t2"]) {
		const condition = parseQueryPredicate(`#form/codes = '${text}'`, scope);
		expect(condition).toMatchObject({ right: term(literal(text)) });
	}
	expect(parseQueryPredicate("#form/codes = '1 2'", scope)).toMatchObject({
		right: term({ kind: "choice", field: choices, options: [one, two] }),
	});
});

it("keeps typed and Boolean membership choices through a rename and a record edit", () => {
	const { scope } = visitFixture();
	const condition = parseQueryPredicate(
		"selected-any(#form/codes, literal('1', 'text'), literal('2', 'multi_select'), true())",
		scope,
	);
	expect(condition).toMatchObject({
		values: [one, two, confirmed].map((option) => ({
			kind: "choice",
			field: choices,
			options: [option],
		})),
	});
	const renamed = visitFixture("first", "yes");
	const { formUuid } = renamed;
	const operationUuid = testUuid("create-visit");
	const doc = editDoc(renamed.doc, (doc) => {
		doc.forms[formUuid] = {
			...renamed.doc.forms[formUuid],
			caseOperations: [
				{
					uuid: operationUuid,
					id: "create_visit",
					action: "create",
					target: { kind: "new" },
					caseType: "visit",
					name: term(literal("Visit")),
					condition,
				},
			],
		};
	});
	expect(queryPrinter(renamed.scope).predicate(condition)).toBe(
		"selected-any(#form/codes, 'first', '2', 'yes')",
	);
	const slot = {
		entity: "form",
		uuid: formUuid,
		slot: "case_operation_condition",
		member: { operationUuid },
	} as const;
	expect(
		recordDialectRoundTrip(doc, slot, condition, new Map()),
	).toBeUndefined();
	const context = slotContext(doc, slot, new Map());
	if (!context) throw new Error("Missing Save to Case condition.");
	expect(checkExpression(condition, context).errors).toEqual([]);
	if (condition.kind !== "multi-select-contains")
		throw new Error("Expected a membership test.");
	expect(
		checkExpression(
			{
				...condition,
				values: [
					{ kind: "choice", field: choices, options: [testUuid("removed")] },
				],
			},
			context,
		).errors,
	).toMatchObject([{ code: "unknown-form-field", path: ["values", 0] }]);
});

it("checks the question and each choice value and keeps server grouping property-only", () => {
	const { scope } = visitFixture();
	const check = (source: string) =>
		inferRecordQuery(
			parseQueryPredicate(source, scope),
			scope.typeContext,
			"condition",
		);
	expect(check("selected-any(#form/codes, '1')").errors).toEqual([]);
	expect(check("selected-any(#form/note, '1')").errors).toMatchObject([
		{ code: "multi-select-property", path: ["property"] },
	]);
	expect(check("selected-any(#form/codes, 1)").errors).toMatchObject([
		{ code: "incompatible-values", path: ["values", 0] },
	]);
	for (const [name, type] of [
		["selected-any", "text"],
		["selected-all", "multi_select"],
	]) {
		const source = (value: string) =>
			`${name}(#form/codes, false(), literal(${value}, '${type}'))`;
		expect(check(source("'1'")).errors).toEqual([]);
		expect(check(source("1")).errors).toMatchObject([
			{ code: "incompatible-values", path: ["values", 1] },
		]);
	}
	for (const type of ["int", "single_select"]) {
		const source = `selected-any(#form/codes, literal('1', '${type}'))`;
		expect(check(source).errors).toMatchObject([
			{ code: "incompatible-values", path: ["values", 0] },
		]);
	}
	expect(() =>
		parseQueryPredicate("search-selected-all(#form/codes, '1 2')", scope),
	).toThrow("This argument needs a record property.");
});

// --- The chosen case -------------------------------------------------------

it("keeps form and row reads distinct outside the hashtag alphabet", () => {
	const doc = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "first.name", label: "First name" },
					{ name: "_probe", label: "Probe" },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "q", label: "Q" })],
					},
				],
			},
		],
	});
	const scope = new AuthoringScope({
		doc,
		formUuid: Object.values(doc.forms)[0].uuid,
		currentCaseType: "patient",
	}).forRows("patient");
	for (const [source, kind, property] of [
		[
			"record-property('first.name', 'patient', 'form')",
			"form-case",
			"first.name",
		],
		["property('patient', 'first.name')", "prop", "first.name"],
		["#case/_probe", "form-case", "_probe"],
		["#row/_probe", "prop", "_probe"],
	]) {
		const value = parseQueryValue(source, scope);
		expect(value).toEqual({
			kind: "term",
			term: { kind, caseType: "patient", property },
		});
		expect(queryPrinter(scope).value(value)).toBe(source);
	}
	for (const bad of [
		"record-property('first.name', 'patient', 'row')",
		"record-property('first.name', 'patient', 'form', 'extra')",
		"record-property('first.name', 'household', 'form')",
	])
		expect(() => parseQueryValue(bad, scope), bad).toThrow();
});

it.each([
	["cases('patient')", {}],
	["device-record-at('patient', 1)", { first: true }],
	["device-record-at('patient', 2)", { restoredPosition: 2 }],
	[
		"device-record-at('patient', 2, (#case/district = 'north'))",
		{ restoredPosition: 2 },
	],
] as const)(
	"round-trips a restored row property from %s",
	(selection, position) => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "district", label: "District" }],
				},
				{
					name: "household",
					properties: [{ name: "district", label: "District" }],
				},
			],
			modules: [],
		});
		const scope = new AuthoringScope({ doc, currentCaseType: "household" });
		const expression: Expression = {
			kind: "project",
			of: parseQueryValue(selection, scope),
			value: { kind: "prop", caseType: "patient", property: "district" },
		};
		const printed = queryPrinter(scope).value(expression);
		expect(expression.of).toMatchObject(position);
		expect(printed).toBe(`row-value(${selection}, #case/district)`);
		expect(parseQueryValue(printed, scope)).toEqual(expression);
	},
);

it("keeps an untyped restore position and named relationship through authoring text", () => {
	const doc = buildDoc({ caseTypes: [], modules: [] });
	const scope = new AuthoringScope({ doc });
	const text =
		"row-value(device-record-at(2, (linked-record-id('visit.ref') = 'clinic-a')), record-attribute('external_id'))";
	const expression = parseQueryValue(text, scope);
	expect(expression).toMatchObject({
		kind: "project",
		of: {
			kind: "cases",
			source: "casedb",
			restoredPosition: 2,
			where: [
				{
					kind: "eq",
					left: {
						kind: "term",
						term: { kind: "case-index", identifier: "visit.ref" },
					},
				},
			],
		},
		value: { kind: "restored-property", name: "external_id", attribute: true },
	});
	expect(queryPrinter(scope).value(expression)).toBe(text);
	expect(() => parseQueryValue("linked-record-id('visit.ref')", scope)).toThrow(
		"A linked record ID needs a record row in scope.",
	);
});

const householdType: CaseType = {
	name: "Household",
	properties: [
		{ name: "village", label: proseText("Village"), data_type: "text" },
	],
};
const memberType: CaseType = {
	name: "Member",
	parent_type: "Household",
	relationship: "child",
	properties: [{ name: "age", label: proseText("Age"), data_type: "int" }],
};
function menuDoc(): BlueprintDoc {
	return buildDoc({
		caseTypes: [householdType, memberType],
		modules: [
			{ uuid: "menu-households", name: "Households", caseType: "Household" },
			{
				uuid: "menu-members",
				name: "Members",
				caseType: "Member",
				parentCaseModuleUuid: "menu-households",
			},
			{ uuid: "menu-survey", name: "Survey" },
			{
				uuid: "menu-group",
				name: "Group visits",
				caseType: "Household",
				caseListConfig: {
					...caseListConfig([]),
					selection: { kind: "multiple", maximum: 5 },
				},
			},
			{ uuid: "menu-twin-a", name: "Twins", caseType: "Household" },
			{ uuid: "menu-twin-b", name: "Twins", caseType: "Household" },
		],
	});
}
const menus = menuDoc();
const [households, members, , , twinA, twinB] = menus.moduleOrder;
const memberScope = new AuthoringScope({
	doc: menus,
	moduleUuid: members,
	currentCaseType: "Member",
});
const memberPrinter = queryPrinter(memberScope);

it("reads the case chosen in a menu by the menu's name, id or UUID, and prints it by name", () => {
	expect(parseQueryValue("chosen-case('Households')", memberScope)).toEqual(
		chosenCaseId(households),
	);
	const village = parseQueryValue(
		"chosen-case-property('Households', 'village')",
		memberScope,
	);
	expect(village).toEqual(
		chosenCaseProperty(households, "Household", "village"),
	);
	expect(memberPrinter.value(village)).toBe(
		"chosen-case-property('Households', 'village')",
	);
	for (const address of ["households", households]) {
		const parsed = parseQueryValue(`chosen-case('${address}')`, memberScope);
		expect(parsed).toEqual(chosenCaseId(households));
		expect(memberPrinter.value(parsed)).toBe("chosen-case('Households')");
	}
	// A name two menus share prints the stable address, which reads back.
	const twin = parseQueryValue(`chosen-case('${twinA}')`, memberScope);
	expect(memberPrinter.value(twin)).toBe(`chosen-case('${twinA}')`);
	expect(parseQueryValue(memberPrinter.value(twin), memberScope)).toEqual(twin);
	for (const source of [
		"via(ancestor('parent'), #case/case_id) = chosen-case('Households')",
		"#case/age > 0 and chosen-case-property('Households', 'village') = 'North'",
		"in(chosen-case-property('Households', 'village'), 'North', 'South')",
		"#case/closed_on >= datetime('2026-01-01')",
	]) {
		const parsed = parseQueryPredicate(source, memberScope);
		expect(
			parseQueryPredicate(memberPrinter.predicate(parsed), memberScope),
			source,
		).toEqual(parsed);
	}
	expect(
		parseQueryPredicate(
			"#case/closed_on >= datetime('2026-01-01')",
			memberScope,
		),
	).toMatchObject({
		left: {
			kind: "term",
			term: { kind: "prop", caseType: "Member", property: "closed_on" },
		},
	});
});

it("refuses a chosen-case read of a menu that has no one chosen case", () => {
	const refusal = (source: string) => {
		try {
			parseQueryValue(source, memberScope);
		} catch (error) {
			expect(error).toBeInstanceOf(AuthoringInputError);
			return (error as Error).message;
		}
		throw new Error(`${source} was accepted`);
	};
	expect(refusal("chosen-case('Clinics')")).toBe(
		"This app has no menu called Clinics. You can use one of its menus: Households, Members, Survey, Group visits, Twins, Twins.",
	);
	expect(refusal("chosen-case('Twins')")).toBe(
		`More than one menu is called Twins. You can name the one you mean by its ID: ${twinA}, ${twinB}.`,
	);
	expect(refusal("chosen-case('Survey')")).toBe(
		"Survey doesn't ask the worker to choose a case, so there's no chosen case to read. You can use a menu that does, such as Households.",
	);
	expect(refusal("chosen-case-property('Group visits', 'village')")).toBe(
		"In Group visits the worker chooses several cases at once, so there's no one chosen case to read. You can use a menu where one case is chosen.",
	);
	expect(() =>
		parseQueryPredicate("chosen-case('Households')", memberScope),
	).toThrow(/chosen-case\(\).*condition/);
});

/**
 * The record dialect's round trip over drawn trees: every arm this pull
 * request widens, the chosen case drawn only from the menu the Members list's
 * entry passes through (its parent selection, Households).
 */
it("prints and parses back every drawn record condition unchanged", () => {
	const text = fc.constantFrom("North", "it's", 'say "hi"', "");
	const literalValue = fc.oneof(
		text.map((value) => ({ kind: "term", term: { kind: "literal", value } })),
		fc
			.integer({ min: -1000, max: 1000 })
			.map((value) => ({ kind: "term", term: { kind: "literal", value } })),
	) as fc.Arbitrary<Expression>;
	const prop = (property: string): Expression => ({
		kind: "term",
		term: { kind: "prop", caseType: "Member", property },
	});
	const runtime = fc.constantFrom<Expression>(
		{ kind: "term", term: { kind: "session-context", field: "username" } },
		chosenCaseId(households),
		chosenCaseProperty(households, "Household", "village"),
	);
	const value = fc.oneof(
		literalValue,
		runtime,
		fc.constantFrom<Expression>(
			prop("age"),
			prop("case_name"),
			{ kind: "today" },
			{ kind: "date-coerce", value: prop("age") },
			{
				kind: "datetime-coerce",
				value: {
					kind: "term",
					term: { kind: "literal", value: 19000.5, data_type: "decimal" },
				},
			},
			{ kind: "term", term: { kind: "case-row-type" } },
		),
	);
	const { condition } = fc.letrec<{ condition: Expression }>((tie) => ({
		condition: fc.oneof(
			{ depthSize: "small", withCrossShrink: true },
			fc
				.tuple(fc.constantFrom("eq", "neq", "gt", "lte"), value, value)
				.map(([kind, left, right]) => ({ kind, left, right }) as Expression),
			fc.constantFrom("Household", "Member").map(
				(caseType): Expression => ({
					kind: "eq",
					left: { kind: "term", term: { kind: "case-row-type" } },
					right: { kind: "term", term: { kind: "case-type", caseType } },
				}),
			),
			fc
				.tuple(
					fc.constantFrom("any", "all"),
					fc.array(
						fc.oneof(
							fc
								.constantFrom("a", "b")
								.map((value) => ({ kind: "literal", value })),
							runtime,
						),
						{ minLength: 1, maxLength: 3 },
					),
				)
				.map(
					([quantifier, values]) =>
						({
							kind: "multi-select-contains",
							quantifier,
							property: { kind: "prop", caseType: "Member", property: "age" },
							values,
						}) as Expression,
				),
			fc
				.tuple(
					fc.oneof(
						fc.integer({ min: 1, max: 100 }),
						fc.constant<Expression>({ kind: "double", value: prop("age") }),
					),
					fc.oneof(fc.constantFrom(...DISTANCE_UNITS), runtime),
				)
				.map(
					([distance, unit]) =>
						({
							kind: "within-distance",
							property: { kind: "prop", caseType: "Member", property: "age" },
							center: {
								kind: "term",
								term: { kind: "literal", value: "1 2" },
							},
							distance,
							unit,
						}) as Expression,
				),
			fc
				.tuple(tie("condition"), tie("condition"))
				.map(([a, b]) => ({ kind: "and", clauses: [a, b] }) as Expression),
			tie("condition").map((clause) => ({ kind: "not", clause }) as Expression),
			fc
				.tuple(
					fc.constantFrom("eq", "neq"),
					value,
					fc.array(value, { minLength: 1, maxLength: 3 }),
				)
				.map(
					([kind, left, items]) =>
						({
							kind,
							left,
							right: { kind: "value-list", items },
						}) as Expression,
				),
			fc
				.tuple(tie("condition"), tie("condition"), tie("condition"))
				.map(
					([cond, then, otherwise]) =>
						({ kind: "if", cond, then, else: otherwise }) as Expression,
				),
			fc.tuple(runtime, tie("condition"), tie("condition")).map(
				([on, then, fallback]) =>
					({
						kind: "switch",
						on,
						cases: [{ when: { kind: "literal", value: "North" }, then }],
						fallback,
					}) as Expression,
			),
		),
	}));
	fc.assert(
		fc.property(condition, (tree) => {
			const printed = memberPrinter.predicate(tree);
			expect(parseQueryPredicate(printed, memberScope), printed).toEqual(tree);
		}),
		{ seed: 20261019, numRuns: 300 },
	);
});

it("round trips a captured-file link through the record authoring grammar", () => {
	const expression = parseQueryValue("capture-link(#form/photo)", scope);
	expect(expression).toEqual({
		kind: "term",
		term: { kind: "capture-link", field: identity("field", "photo") },
	});
	expect(parseQueryValue(printer.value(expression), scope)).toEqual(expression);
	expect(() => parseQueryValue("capture-link('photo')", scope)).toThrow(
		"one question",
	);
});
