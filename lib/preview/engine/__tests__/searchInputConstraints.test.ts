import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { choiceRow } from "@/lib/__tests__/caseChoiceFixture";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import type { CaseRow } from "@/lib/case-store";
import { w } from "@/lib/commcare/xpath/wire/builders";
import {
	caseDbInstance,
	searchInputInstance,
} from "@/lib/commcare/xpath/wire/instances";
import type { SearchInputDef } from "@/lib/domain";
import {
	COMMCARE_SEARCH_INVALID_MESSAGE,
	hiddenSearchInputDef,
	SEARCH_INPUT_REQUIRED_DEFAULT_MESSAGE,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	and,
	coalesce,
	count,
	type Expression,
	eq,
	gt,
	input,
	isBlank,
	literal,
	lte,
	matchesPattern,
	not,
	or,
	prop,
	sessionContext,
	term,
	today,
} from "@/lib/domain/expression";
import {
	ANDROID_RULES,
	WEB_APPS_RULES,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { evaluateAsync } from "../../xpath/asyncEvaluator";
import { toBoolean } from "../../xpath/coerce";
import {
	XPathInvalidPathError,
	type XPathNode,
} from "../../xpath/runtimeValues";
import { readPreviewScreen } from "../dataRefusal";
import type { PreviewSearchSessionValues } from "../identity";
import * as runtimeBindings from "../runtimeBindings";
import { searchCheckEvaluation } from "../searchCheckEvaluation";
import {
	type SearchScreenXPath,
	searchConstraintsReadRestoredCases,
	searchScreenWorkerInstances,
} from "../searchExpressionEvaluation";
import {
	readSearchScreenConditionsAtOpen,
	searchInputConstraintErrors,
	searchInputConstraintErrorsOnDevice,
	searchInputRequiredMarks,
	searchInputRequiredMarksOnDevice,
} from "../searchInputConstraints";
import {
	manualSearchSubmission,
	searchInputSubmissionErrors,
	searchInputSubmissionErrorsOnDevice,
} from "../searchInputValidation";
import {
	openSearchRunState,
	untouchedSearchAnswers,
	webSearchOpeningState,
} from "../searchRunState";
import * as xpathInstances from "../xpathInstances";

/** The worker's side of the device path: the printed text over the
 * instances it was sent with, through the real async Java Pattern evaluator. */
async function evaluatePatternSource(
	xpath: SearchScreenXPath,
): Promise<boolean> {
	return toBoolean(
		await evaluateAsync(xpath.source, {
			contextPath: "",
			position: 1,
			getValue: () => undefined,
			resolveXPathInstance: (instanceId) => xpath.instances.get(instanceId),
		}),
	);
}

const NAME = testUuid("00000000-0000-0000-0000-0000000000b1");
const PHONE = testUuid("00000000-0000-0000-0000-0000000000b2");
const SSN = testUuid("00000000-0000-0000-0000-0000000000b3");

const SESSION: PreviewSearchSessionValues = {
	context: { username: "asha" },
	user: {},
	userPropertySlugs: {},
};

const name = simpleSearchInputDef(NAME, "name", "Name", "text", "case_name", {
	required: {},
});
const phone = simpleSearchInputDef(PHONE, "phone", "Phone", "text", "phone", {
	// Required only when the name is blank: one of the two identifies.
	required: { when: isBlank(input(NAME)), message: "Give a name or a phone" },
});
const ssn = simpleSearchInputDef(SSN, "ssn", "SSN", "text", "ssn", {
	validation: {
		rule: matchesPattern(input(SSN), "^[0-9]{3}-[0-9]{2}-[0-9]{4}$"),
		message: "Use the 123-45-6789 shape",
	},
});
const INPUTS = [name, phone, ssn];

describe("the full device function vocabulary on Search", () => {
	it("stops a repeated clock read only where the Search check runs", () => {
		let value: Expression = { kind: "call", fn: "string", args: [today()] };
		for (let i = 0; i < 7; i++) value = coalesce(term(literal("")), value);
		const fields = [{ ...name, required: { when: isBlank(value) } }];
		const world = constraintEnvironment(fields);
		const args = [fields, new Map<string, string>(), SESSION, world] as const;
		const limit = {
			kind: "refused",
			refusal: { reason: { kind: "search-replay-limit" } },
		};
		expect(
			readPreviewScreen(() => readSearchScreenConditionsAtOpen(...args)),
		).toMatchObject(limit);
		expect(
			readPreviewScreen(() =>
				searchInputRequiredMarks(WEB_APPS_RULES, ...args),
			),
		).toMatchObject(limit);
		expect(searchInputRequiredMarks(ANDROID_RULES, ...args).size).toBe(0);
	});

	it("joins answer text synchronously and keeps both kinds of asynchronous calls on the worker", async () => {
		const fields: SearchInputDef[] = [
			{
				...name,
				required: {
					when: eq(
						{
							kind: "call",
							fn: "sleep",
							args: [term(literal(0)), term(literal("x"))],
						},
						literal("x"),
					),
				},
				validation: {
					rule: eq(
						{
							kind: "call",
							fn: "join",
							args: [
								term(literal(" ")),
								term(input(NAME)),
								term(literal("district")),
							],
						},
						literal("north district"),
					),
					message: "Choose north",
				},
			},
			{
				...phone,
				validation: {
					rule: eq(
						{
							kind: "call",
							fn: "replace",
							args: [term(input(PHONE)), term(literal("-")), term(literal(""))],
						},
						literal("123"),
					),
					message: "Choose 123",
				},
			},
		];
		const world = constraintEnvironment(fields);
		const values = new Map([
			["name", "south"],
			["phone", "1-12"],
		]);
		const options = { evaluateOnDevice: evaluatePatternSource };
		const args = [fields, values, SESSION, world] as const;
		expect(
			searchInputRequiredMarks(WEB_APPS_RULES, ...args).get("name"),
		).toBeUndefined();
		expect(
			(
				await searchInputRequiredMarksOnDevice(WEB_APPS_RULES, ...args, options)
			).get("name"),
		).toBe(true);
		expect(searchInputConstraintErrors(WEB_APPS_RULES, ...args)).toEqual(
			new Map([["name", "Choose north"]]),
		);
		expect(
			await searchInputConstraintErrorsOnDevice(
				WEB_APPS_RULES,
				...args,
				options,
			),
		).toEqual(
			new Map([
				["name", "Choose north"],
				["phone", "Choose 123"],
			]),
		);
		expect(
			await searchInputConstraintErrorsOnDevice(
				ANDROID_RULES,
				...args,
				options,
			),
		).toEqual(new Map());
		const open = readSearchScreenConditionsAtOpen(...args);
		const worker = vi.fn(evaluatePatternSource);
		await open?.(worker);
		expect(worker.mock.calls.map(([xpath]) => xpath.source)).toEqual([
			expect.stringContaining("sleep("),
			expect.stringContaining("replace("),
		]);
		values.set("name", "north");
		values.set("phone", "1-23");
		expect(
			await searchInputConstraintErrorsOnDevice(
				WEB_APPS_RULES,
				...args,
				options,
			),
		).toEqual(new Map());
	});
});

describe("a Search check that counts answers", () => {
	const answer = term(input(PHONE));
	const hasPhone = gt(count(answer), literal(0));
	const source = simpleSearchInputDef(
		PHONE,
		"phone",
		"Phone",
		"text",
		"phone",
		{
			allowBlank: true,
		},
	);
	const fields = [
		source,
		{
			...name,
			required: { when: hasPhone, message: "Please include a name." },
			validation: { rule: hasPhone, message: "Please include a phone number." },
		},
	];
	const environment = constraintEnvironment(fields);

	it("counts an initialized or explicitly submitted blank and omits a cleared widget", () => {
		const mark = (values: Map<string, string>, opening = false) =>
			searchInputRequiredMarks(
				WEB_APPS_RULES,
				fields,
				values,
				SESSION,
				opening ? { ...environment, openingSearch: true } : environment,
			).get("name");
		const cleared = new Map([["phone", ""]]);
		const blank = new Map([
			[runtimeBindings.searchForBlankKey("phone"), "true"],
		]);
		expect(mark(new Map())).toBe(false);
		expect(mark(cleared, true)).toBe(true);
		expect(mark(cleared)).toBe(false);
		expect(mark(blank)).toBe(true);
		expect(mark(new Map([["phone", "123"]]))).toBe(true);
		for (const [answers, expected] of [
			[blank, "Please include a name."],
			[new Map([["name", "Ada"]]), "Please include a phone number."],
			[new Map([...blank, ["name", "Ada"]]), undefined],
		] as const) {
			for (const rules of [WEB_APPS_RULES, ANDROID_RULES]) {
				expect(
					searchInputConstraintErrors(
						rules,
						fields,
						answers,
						SESSION,
						environment,
					).get("name"),
				).toBe(rules === WEB_APPS_RULES ? expected : undefined);
			}
		}
	});

	it.each([
		{ start: "Ada#,#Maya", shown: undefined, error: "Please add a name." },
		{ start: "   ", shown: "   ", error: "Please add a name." },
		{ start: `A'da#,#"Maya"`, shown: undefined, error: "quotation mark" },
		{ start: " Ada ", shown: " Ada ", error: undefined },
	])(
		"checks the Web Apps widget and the original answer for '$start'",
		async ({ start, shown, error }) => {
			const prompts = [
				{ ...source, default: term(literal("")) },
				{
					...name,
					default: term(literal(start)),
					required: { when: hasPhone, message: "Please add a name." },
				},
			];
			const world = constraintEnvironment(prompts);
			const config = world.doc.modules[world.moduleUuid].caseListConfig;
			if (!config) throw new Error("Expected a Search screen");
			const run = webSearchOpeningState(
				prompts,
				openSearchRunState("people", prompts, SESSION, world),
			);
			expect(run.draft.get("name")).toBe(shown);
			for (const evaluateOnDevice of [undefined, evaluatePatternSource]) {
				const result = await manualSearchSubmission(
					WEB_APPS_RULES,
					config,
					"person",
					run.widgetAnswers(run.draft),
					SESSION,
					world,
					{ openingAnswers: untouchedSearchAnswers(run), evaluateOnDevice },
				);
				expect(result.openingBlocked).toBe(error !== undefined);
				if (error) expect(result.errors.get("name")).toContain(error);
				else expect(result.errors.size).toBe(0);
			}
		},
	);

	it("checks the posted answers after the opening check passes", async () => {
		const config =
			environment.doc.modules[environment.moduleUuid].caseListConfig;
		if (!config) throw new Error("Expected a Search screen");
		const posted = new Map([["name", "Ada"]]);
		const result = await manualSearchSubmission(
			WEB_APPS_RULES,
			config,
			"person",
			posted,
			SESSION,
			environment,
			{
				openingAnswers: new Map([...posted, ["phone", ""]]),
				evaluateOnDevice: evaluatePatternSource,
			},
		);
		expect(result.openingBlocked).toBe(false);
		expect(result.errors.get("name")).toBe("Please include a phone number.");
	});

	it("rechecks an answered field when Web Apps omits its untouched blank sibling", async () => {
		const prompts = [
			{ ...source, default: term(literal("")) },
			{
				...name,
				default: term(literal("[a")),
				required: {
					when: or(
						eq(count(answer), literal(1)),
						matchesPattern(sessionContext("username"), term(input(NAME))),
					),
				},
			},
		];
		const world = constraintEnvironment(prompts);
		const config = world.doc.modules[world.moduleUuid].caseListConfig;
		if (!config) throw new Error("Expected a Search screen");
		const opened = openSearchRunState("people", prompts, SESSION, world);
		await opened.checkOpening?.(evaluatePatternSource);
		const run = webSearchOpeningState(prompts, opened);
		const openingAnswers = untouchedSearchAnswers(run);
		const posted = run.widgetAnswers(run.draft);
		if (!openingAnswers) throw new Error("Expected untouched Search answers");
		expect(openingAnswers.get("phone")).toBe("");
		expect(posted.get("name")).toBe("[a");
		expect(
			runtimeBindings.searchInputInstanceValues(prompts, posted).has("phone"),
		).toBe(false);
		const openingErrors = await searchInputSubmissionErrorsOnDevice(
			WEB_APPS_RULES,
			config,
			"person",
			openingAnswers,
			SESSION,
			{ ...world, openingSearch: true },
			{ widgetAnswers: posted, evaluateOnDevice: evaluatePatternSource },
		);
		expect(openingErrors.size).toBe(0);
		const submit = (rules: typeof WEB_APPS_RULES) =>
			manualSearchSubmission(rules, config, "person", posted, SESSION, world, {
				openingAnswers,
				evaluateOnDevice: evaluatePatternSource,
			});
		// Core's initial count short-circuits the malformed pattern. Only
		// the Web Apps post evaluates the condition against a missing Phone.
		await expect(submit(WEB_APPS_RULES)).rejects.toThrow(
			"The regular expression is invalid.",
		);
		expect((await submit(ANDROID_RULES)).errors.size).toBe(0);
	});

	it("enforces an authored mixed-quote check on Web Apps only", async () => {
		const message = "Please use one kind of quotation mark.";
		const rule = not(
			and(
				count(answer),
				{ kind: "call", fn: "contains", args: [answer, term(literal("'"))] },
				{ kind: "call", fn: "contains", args: [answer, term(literal('"'))] },
			),
		);
		const prompts = [{ ...source, validation: { rule, message } }];
		const world = constraintEnvironment(prompts);
		const config = world.doc.modules[world.moduleUuid].caseListConfig;
		if (!config) throw new Error("Expected a Search screen");
		for (const text of ["", "123", "a'b", 'a"b', `a'b"c`]) {
			const values = new Map([["phone", text]]);
			for (const rules of [WEB_APPS_RULES, ANDROID_RULES]) {
				const errors = await searchInputSubmissionErrorsOnDevice(
					rules,
					config,
					"person",
					values,
					SESSION,
					world,
					{ evaluateOnDevice: evaluatePatternSource },
				);
				expect(errors.get("phone")).toBe(
					rules === WEB_APPS_RULES && text === `a'b"c` ? message : undefined,
				);
			}
		}
	});
});

it.each(["any type", "one type", "matching text"] as const)(
	"checks required against restored cases (%s)",
	(selection) => {
		const input = {
			...name,
			required: {
				when: gt(
					count({
						kind: "cases",
						source: "casedb",
						where:
							selection === "any type"
								? []
								: [
										eq(
											{ kind: "case-row-type" },
											{ kind: "case-type", caseType: "person" },
										),
										...(selection === "matching text"
											? [eq(prop("person", "phone"), literal("yes"))]
											: []),
									],
					}),
					literal(0),
				),
				message: "Give a name",
			},
		};
		const fields = [input];
		const environment = constraintEnvironment(fields);
		const caseRow = (caseType: string, phone = "yes"): CaseRow => ({
			app_id: "worker-search",
			case_id: caseType,
			case_type: caseType,
			case_name: caseType,
			owner_id: "worker",
			status: "open",
			closed_on: null,
			external_id: null,
			modified_on: new Date(0),
			opened_on: new Date(0),
			parent_case_id: null,
			properties: { phone },
		});
		const withCases = (rows: CaseRow[]) => ({
			...environment,
			caseDatabase: { rows, indices: [] },
		});
		const empty = new Map<string, string>();
		const mark = (world: Parameters<typeof searchInputRequiredMarks>[4]) =>
			searchInputRequiredMarks(
				WEB_APPS_RULES,
				fields,
				empty,
				SESSION,
				world,
			).get("name");
		expect(mark(environment)).toBeUndefined();
		expect(mark(withCases([]))).toBe(false);
		expect(mark(withCases([caseRow("outside")]))).toBe(
			selection === "any type",
		);
		expect(mark(withCases([caseRow("person", "no")]))).toBe(
			selection !== "matching text",
		);
		const one = withCases([caseRow("outside"), caseRow("person")]);
		expect(mark(one)).toBe(true);
		expect(
			searchInputConstraintErrors(
				WEB_APPS_RULES,
				fields,
				empty,
				SESSION,
				one,
			).get("name"),
		).toBe("Give a name");
		expect(
			searchInputConstraintErrors(
				WEB_APPS_RULES,
				fields,
				new Map([["name", "Amina"]]),
				SESSION,
				one,
			).size,
		).toBe(0);
		expect(
			searchInputConstraintErrors(ANDROID_RULES, fields, empty, SESSION, one)
				.size,
		).toBe(0);
	},
);

it("casts zero or one restored case node as false and reports a plural cast at entry or submission", () => {
	const fields: SearchInputDef[] = [
		{
			...name,
			required: {
				when: {
					kind: "call",
					fn: "boolean",
					args: [
						{ kind: "cases" as const, source: "casedb" as const, where: [] },
					],
				},
			},
		},
	];
	const environment = constraintEnvironment(fields);
	const values = new Map<string, string>();
	const withRows = (rows: CaseRow[]) => ({
		...environment,
		caseDatabase: { rows, indices: [] },
	});
	const first = choiceRow("a", "person", "Amina");
	const other = choiceRow("b", "person", "Other");
	for (const rows of [[], [first]])
		expect(
			searchInputRequiredMarks(
				WEB_APPS_RULES,
				fields,
				values,
				SESSION,
				withRows(rows),
			).get("name"),
		).toBe(false);
	expect(() =>
		readSearchScreenConditionsAtOpen(
			fields,
			values,
			SESSION,
			withRows([first, other]),
		),
	).toThrow("XPath nodeset has more than one node");
	expect(() =>
		searchInputConstraintErrors(
			WEB_APPS_RULES,
			fields,
			new Map([["name", "Amina"]]),
			SESSION,
			withRows([first, other]),
		),
	).toThrow("XPath nodeset has more than one node");
});

it("reads the worker’s eligible case order for a field requirement and validation", () => {
	const comparison = eq(
		{
			kind: "project",
			of: {
				kind: "cases",
				source: "casedb",
				restoredPosition: 2,
				where: [
					{
						kind: "neq",
						left: term({ kind: "restored-property", name: "case_name" }),
						right: term(literal("Skip me")),
					},
				],
			},
			value: { kind: "restored-property", name: "case_name" },
		},
		literal("Amina"),
	);
	const fields: SearchInputDef[] = [
		{
			...name,
			required: { when: comparison, message: "Give a name for Amina" },
			validation: {
				rule: comparison,
				message: "This case is outside the worker’s Search order",
			},
		},
	];
	const environment = constraintEnvironment(fields);
	expect(searchConstraintsReadRestoredCases(fields)).toBe(true);
	const a = choiceRow("a", "person", "Amina");
	const b = choiceRow("b", "visitor", "Other");
	const ignored = choiceRow("c", "visitor", "Skip me");
	const check = (rows: CaseRow[], value: string) =>
		searchInputConstraintErrors(
			WEB_APPS_RULES,
			fields,
			new Map([["name", value]]),
			SESSION,
			{ ...environment, caseDatabase: { rows, indices: [] } },
		).get("name");
	expect(check([b, ignored, a], "")).toBe("Give a name for Amina");
	expect(check([b, ignored, a], "Amina")).toBeUndefined();
	expect(check([a, ignored, b], "Other")).toBe(
		"This case is outside the worker’s Search order",
	);
	expect(check([ignored, a], "")).toBeUndefined();
});

it("filters the selected property node without creating one for a missing property", () => {
	const message = "Check the first record’s phone number.";
	const fields: SearchInputDef[] = [
		{
			...name,
			validation: {
				message,
				rule: eq(
					count({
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
						],
					}),
					literal(1),
				),
			},
		},
	];
	const environment = constraintEnvironment(fields);
	const blank = {
		...choiceRow("blank", "person", "Amina"),
		properties: { phone: "" },
	};
	const missing = choiceRow("missing", "person", "Irene");
	const nonblank = {
		...blank,
		case_id: "nonblank",
		properties: { phone: "123" },
	};
	const outside = { ...blank, case_id: "outside", case_type: "outside" };
	function check(rows: CaseRow[]) {
		return searchInputConstraintErrors(
			WEB_APPS_RULES,
			fields,
			new Map([["name", "Amina"]]),
			SESSION,
			{
				...environment,
				caseDatabase: { rows, indices: [] },
			},
		).get("name");
	}
	expect(check([])).toBe(message);
	expect(check([missing, blank])).toBe(message);
	expect(check([blank, missing])).toBeUndefined();
	expect(check([nonblank, blank])).toBe(message);
	expect(check([outside, blank])).toBe(message);
});

it("checks a nonblank answer against a filtered restore across types", () => {
	const answer = simpleSearchInputDef(
		NAME,
		"name",
		"Name",
		"text",
		"case_name",
		{
			validation: {
				rule: gt(
					count({
						kind: "cases",
						source: "casedb",
						where: [
							eq({ kind: "restored-property", name: "ward" }, literal("north")),
							gt(
								{
									kind: "call",
									fn: "number",
									args: [term({ kind: "restored-property", name: "visits" })],
								},
								literal(1),
							),
						],
					}),
					literal(0),
				),
				message: "Give a name with a restored visiting record.",
			},
		},
	);
	const fields = [answer];
	const environment = constraintEnvironment(fields);
	const row = (
		id: string,
		caseType: string,
		ward: string,
		visits: string,
	): CaseRow => ({
		app_id: "worker-search",
		case_id: id,
		case_type: caseType,
		case_name: id,
		owner_id: "worker",
		status: "open",
		closed_on: null,
		external_id: null,
		modified_on: new Date(0),
		opened_on: new Date(0),
		parent_case_id: null,
		properties: { ward, visits },
	});
	const controls = [
		row("x", "visitor", "north", "1"),
		row("y", "person", "south", "12"),
		row("z", "visitor", "north", "pending"),
	];
	const check = (rows: CaseRow[], value = "Amina", platform = WEB_APPS_RULES) =>
		searchInputConstraintErrors(
			platform,
			fields,
			new Map([["name", value]]),
			SESSION,
			{
				...environment,
				caseDatabase: { rows, indices: [] },
			},
		).get("name");
	expect(check(controls)).toBe("Give a name with a restored visiting record.");
	expect(
		check([...controls, row("match", "other", "north", "2")]),
	).toBeUndefined();
	expect(check(controls, "")).toBeUndefined();
	expect(check(controls, "Amina", ANDROID_RULES)).toBeUndefined();
});

describe("searchInputConstraintErrors", () => {
	it("checks the same current Search answer in plain and device predicates", async () => {
		const current = { ...input(NAME), relativeToAnswer: true as const };
		const plain = {
			...name,
			required: undefined,
			validation: {
				rule: lte(
					{ kind: "call", fn: "string-length", args: [term(current)] },
					literal(20),
				),
				message: "Use up to 20 characters",
			},
		};
		const pattern = {
			...plain,
			validation: {
				...plain.validation,
				rule: matchesPattern(current, "^.{1,20}$"),
			},
		};
		for (const value of ["", "a".repeat(20), "a".repeat(21)]) {
			const values = new Map([["name", value]]);
			const expected = value.length > 20 ? plain.validation.message : undefined;
			expect(
				searchInputConstraintErrors(
					WEB_APPS_RULES,
					[plain],
					values,
					SESSION,
					constraintEnvironment([plain]),
				).get("name"),
			).toBe(expected);
			const device = await searchInputConstraintErrorsOnDevice(
				WEB_APPS_RULES,
				[pattern],
				values,
				SESSION,
				constraintEnvironment([pattern]),
				{ evaluateOnDevice: evaluatePatternSource },
			);
			expect(device.get("name")).toBe(expected);
		}
	});

	it("fires an unconditional requirement on a blank answer with the authored or default message", () => {
		const errors = searchInputConstraintErrors(
			WEB_APPS_RULES,
			INPUTS,
			new Map(),
			SESSION,
			constraintEnvironment(INPUTS),
		);
		expect(errors.get("name")).toBe(SEARCH_INPUT_REQUIRED_DEFAULT_MESSAGE);
	});

	// A requirement with no message still keeps the search from running, with a blank message,
	// as Core reports one HQ built blank (`QueryPrompt.getRequiredMessage`); a check with no
	// message of its own reports Core's sentence (`QueryPrompt.getValidationMessage`).
	it("fires a requirement with no message blank, and a check with none of its own with Core's sentence", () => {
		const silent = simpleSearchInputDef(
			NAME,
			"name",
			"Name",
			"text",
			"case_name",
			{
				required: { noMessage: true },
			},
		);
		const bare = simpleSearchInputDef(
			PHONE,
			"phone",
			"Phone",
			"text",
			"phone",
			{
				validation: { rule: eq(input(PHONE), literal("555")) },
			},
		);
		const inputs = [silent, bare];
		const errors = searchInputConstraintErrors(
			WEB_APPS_RULES,
			inputs,
			new Map([["phone", "123"]]),
			SESSION,
			constraintEnvironment(inputs),
		);
		expect(errors.get("name")).toBe("");
		expect(errors.get("phone")).toBe(COMMCARE_SEARCH_INVALID_MESSAGE);
		expect(
			searchInputConstraintErrors(
				ANDROID_RULES,
				inputs,
				new Map([["phone", "123"]]),
				SESSION,
				constraintEnvironment(inputs),
			).size,
		).toBe(0);
	});

	it("fires a conditional requirement only when its condition holds over the siblings", () => {
		expect(
			searchInputConstraintErrors(
				WEB_APPS_RULES,
				INPUTS,
				new Map(),
				SESSION,
				constraintEnvironment(INPUTS),
			).get("phone"),
		).toBe("Give a name or a phone");
		expect(
			searchInputConstraintErrors(
				WEB_APPS_RULES,
				INPUTS,
				new Map([["name", "Asha"]]),
				SESSION,
				constraintEnvironment(INPUTS),
			).has("phone"),
		).toBe(false);
	});

	it("skips the check on a blank answer and never reports two messages for one prompt", () => {
		const errors = searchInputConstraintErrors(
			WEB_APPS_RULES,
			INPUTS,
			new Map([["name", "Asha"]]),
			SESSION,
			constraintEnvironment(INPUTS),
		);
		expect(errors.has("ssn")).toBe(false);
		expect(errors.size).toBe(0);
	});

	it("leaves a pattern-bearing check unjudged where no Pattern engine runs", () => {
		// The scalar thread and the server hold no Java Pattern engine, so the
		// check neither fires nor clears here; the running Search screen judges
		// it in the XPath worker.
		const errors = searchInputConstraintErrors(
			WEB_APPS_RULES,
			INPUTS,
			new Map([
				["name", "Asha"],
				["ssn", "not-a-number"],
			]),
			SESSION,
			constraintEnvironment(INPUTS),
		);
		expect(errors.has("ssn")).toBe(false);
	});

	it("withholds a session-reading constraint on the session-independent pass", () => {
		const bySession = simpleSearchInputDef(
			PHONE,
			"phone",
			"Phone",
			"text",
			"phone",
			{
				required: {
					when: eq(sessionContext("username"), literal("asha")),
					message: "Asha must give a phone",
				},
			},
		);
		expect(
			searchInputConstraintErrors(
				WEB_APPS_RULES,
				[bySession],
				new Map(),
				SESSION,
				constraintEnvironment([bySession]),
				{
					sessionIndependentOnly: true,
				},
			).has("phone"),
		).toBe(false);
		expect(
			searchInputConstraintErrors(
				WEB_APPS_RULES,
				[bySession],
				new Map(),
				SESSION,
				constraintEnvironment([bySession]),
			).get("phone"),
		).toBe("Asha must give a phone");
	});
});

describe("search field checks on Android", () => {
	/* Core checks starting answers when the screen opens. Android draws
	 * no required marks and runs no field checks on submission. */
	it("reports no errors and no marks, on either path", async () => {
		const answers = new Map([["ssn", "12-345"]]);
		expect(
			searchInputConstraintErrors(
				ANDROID_RULES,
				INPUTS,
				answers,
				SESSION,
				constraintEnvironment(INPUTS),
			).size,
		).toBe(0);
		expect(
			(
				await searchInputConstraintErrorsOnDevice(
					ANDROID_RULES,
					INPUTS,
					answers,
					SESSION,
					constraintEnvironment(INPUTS),
					{
						evaluateOnDevice: async () => {
							throw new Error("Android runs no check on the device");
						},
					},
				)
			).size,
		).toBe(0);
		expect(
			[
				...searchInputRequiredMarks(
					ANDROID_RULES,
					INPUTS,
					new Map(),
					SESSION,
					constraintEnvironment(INPUTS),
				).values(),
			].some(Boolean),
		).toBe(false);
	});
});

describe("searchInputConstraintErrorsOnDevice", () => {
	it("judges a pattern-bearing check through the real async Java Pattern evaluator with the answers bound in", async () => {
		const sources: string[] = [];
		const errors = await searchInputConstraintErrorsOnDevice(
			WEB_APPS_RULES,
			INPUTS,
			new Map([
				["name", "Asha"],
				["ssn", "12-345"],
			]),
			SESSION,
			constraintEnvironment(INPUTS),
			{
				evaluateOnDevice: async (xpath) => {
					sources.push(xpath.source);
					return evaluatePatternSource(xpath);
				},
			},
		);
		expect(errors.get("ssn")).toBe("Use the 123-45-6789 shape");
		// The answer is read from the search-input instance, as the device
		// reads it, never substituted into the text.
		expect(sources).toEqual([
			"regex(if(count(instance('search-input:results')/input/field) > 0, instance('search-input:results')/input/field[@name = 'ssn'], ''), '^[0-9]{3}-[0-9]{2}-[0-9]{4}$')",
		]);
	});

	it("clears the check when the real Java Pattern accepts the value", async () => {
		const errors = await searchInputConstraintErrorsOnDevice(
			WEB_APPS_RULES,
			INPUTS,
			new Map([
				["name", "Asha"],
				["ssn", "123-45-6789"],
			]),
			SESSION,
			constraintEnvironment(INPUTS),
			{ evaluateOnDevice: evaluatePatternSource },
		);
		expect(errors.size).toBe(0);
	});

	it("keeps plain constraints on the scalar evaluator", async () => {
		let devicePasses = 0;
		const errors = await searchInputConstraintErrorsOnDevice(
			WEB_APPS_RULES,
			INPUTS,
			new Map(),
			SESSION,
			constraintEnvironment(INPUTS),
			{
				evaluateOnDevice: async () => {
					devicePasses += 1;
					return true;
				},
			},
		);
		expect(devicePasses).toBe(0);
		expect(errors.get("name")).toBe(SEARCH_INPUT_REQUIRED_DEFAULT_MESSAGE);
		expect(errors.get("phone")).toBe("Give a name or a phone");
	});
});

describe("searchInputRequiredMarks", () => {
	it("marks an unconditional requirement always and a conditional one by its verdict over the draft", () => {
		expect([
			...searchInputRequiredMarks(
				WEB_APPS_RULES,
				INPUTS,
				new Map(),
				SESSION,
				constraintEnvironment(INPUTS),
			),
		]).toEqual([
			["name", true],
			["phone", true],
		]);
		expect(
			searchInputRequiredMarks(
				WEB_APPS_RULES,
				INPUTS,
				new Map([["name", "Asha"]]),
				SESSION,
				constraintEnvironment(INPUTS),
			).get("phone"),
		).toBe(false);
	});

	it("leaves a pattern-bearing condition unjudged on the scalar thread and judges it through the real async evaluator", async () => {
		const byPattern = simpleSearchInputDef(
			PHONE,
			"phone",
			"Phone",
			"text",
			"phone",
			{
				required: {
					when: matchesPattern(input(NAME), "^Dr"),
					message: "A doctor needs a phone",
				},
			},
		);
		const draft = new Map([["name", "Dr Asha"]]);
		expect(
			searchInputRequiredMarks(
				WEB_APPS_RULES,
				[name, byPattern],
				draft,
				SESSION,
				constraintEnvironment([name, byPattern]),
			).get("phone"),
		).toBeUndefined();
		const sources: string[] = [];
		const marks = await searchInputRequiredMarksOnDevice(
			WEB_APPS_RULES,
			[name, byPattern],
			draft,
			SESSION,
			constraintEnvironment([name, byPattern]),
			{
				evaluateOnDevice: async (xpath) => {
					sources.push(xpath.source);
					return evaluatePatternSource(xpath);
				},
			},
		);
		expect([...marks]).toEqual([["phone", true]]);
		expect(sources).toEqual([
			"regex(if(count(instance('search-input:results')/input/field) > 0, instance('search-input:results')/input/field[@name = 'name'], ''), '^Dr')",
		]);
	});
});

describe("hidden inputs on the Search screen", () => {
	// The device seeds every hidden prompt's value when it builds the query
	// screen, so a condition reading one judges the seeded value before the
	// worker searches, not blank.
	const SEARCH_MODE = testUuid("00000000-0000-0000-0000-0000000000b4");
	const mode = hiddenSearchInputDef(
		SEARCH_MODE,
		"search_mode",
		"Search mode",
		term(literal("strict")),
	);
	const strictPhone = simpleSearchInputDef(
		PHONE,
		"phone",
		"Phone",
		"text",
		"phone",
		{
			required: {
				when: eq(input(SEARCH_MODE), literal("strict")),
				message: "Strict searches need a phone",
			},
		},
	);

	it("judges a condition reading a hidden input against its seeded value", () => {
		expect(
			searchInputConstraintErrors(
				WEB_APPS_RULES,
				[mode, strictPhone],
				new Map(),
				SESSION,
				constraintEnvironment([mode, strictPhone]),
			).get("phone"),
		).toBe("Strict searches need a phone");
		expect(
			searchInputRequiredMarks(
				WEB_APPS_RULES,
				[mode, strictPhone],
				new Map(),
				SESSION,
				constraintEnvironment([mode, strictPhone]),
			).get("phone"),
		).toBe(true);
	});

	it("keeps a hidden value the submitted bag already carries", () => {
		expect(
			searchInputConstraintErrors(
				WEB_APPS_RULES,
				[mode, strictPhone],
				new Map([["search_mode", "loose"]]),
				SESSION,
				constraintEnvironment([mode, strictPhone]),
			).has("phone"),
		).toBe(false);
	});

	it("keeps an absent field distinct from an empty manager and preserves collection order", () => {
		const fields = ["b", "a", "c"].map((key) =>
			simpleSearchInputDef(testUuid(key), key, key, "text", "phone"),
		);
		const environment = constraintEnvironment(fields);
		const instance = searchInputInstance("search-input:results");
		const absent = w.instance(instance, [
			w.step("input"),
			w.step("field", [w.eq(w.context([w.attr("name")]), w.str("c"))]),
		]);
		// This raw read has no scalar guard. With no answers at all the
		// path is invalid. Among other answers its empty selection is valid.
		const blank = w.eq(w.call("string", [absent]), w.str(""));
		const empty = searchCheckEvaluation(
			fields,
			new Map(),
			SESSION,
			environment,
		);
		expect(() => empty.evaluate(blank)).toThrow(XPathInvalidPathError);
		const checks = searchCheckEvaluation(
			fields,
			new Map([
				["b", "second"],
				["a", "first"],
			]),
			SESSION,
			environment,
		);
		expect(checks.evaluate(blank)).toBe(true);
		const all = w.instance(instance, [w.step("input"), w.step("field")]);
		const first = w.instance(instance, [
			w.step("input"),
			w.step("field", [w.num(1)]),
		]);
		expect(checks.evaluate(w.eq(w.call("count", [all]), w.num(2)))).toBe(true);
		expect(checks.evaluate(w.eq(first, w.str("first")))).toBe(true);
	});

	it("keeps a named answer's sibling position inside a restored-case test", () => {
		const fields = ["a", "b"].map((key) =>
			simpleSearchInputDef(testUuid(key), key, key, "text", "phone"),
		);
		const second = w.instance(searchInputInstance("search-input:results"), [
			w.step("input"),
			w.step("field", [w.eq(w.context([w.attr("name")]), w.str("b"))]),
		]);
		const selected = w.instance(caseDbInstance(), [
			w.step("casedb"),
			w.step("case", [w.eq(w.call("position", [second]), w.num(1))]),
		]);
		const check = w.eq(w.call("count", [selected]), w.num(1));
		const environment = {
			...constraintEnvironment(fields),
			caseDatabase: {
				rows: [choiceRow("patient", "person", "Amina")],
				indices: [],
			},
		};
		const values = new Map([
			["b", "two"],
			["a", "one"],
		]);
		expect(
			searchCheckEvaluation(fields, values, SESSION, environment).evaluate(
				check,
			),
		).toBe(true);
		values.delete("a");
		expect(
			searchCheckEvaluation(fields, values, SESSION, environment).evaluate(
				check,
			),
		).toBe(false);
	});

	it("visits a bounded number of answer fields per generated opening check", () => {
		function visits(size: number) {
			const fields = Array.from({ length: size }, (_, index) =>
				simpleSearchInputDef(
					testUuid(`alias-${index}`),
					`alias_${index}`,
					`Phone ${index}`,
					"text",
					"phone",
				),
			);
			const values = new Map(fields.map(({ name }) => [name, "123"] as const));
			// Count the fields traversed by the emitted XPath, even when
			// all checks share the same underlying answer instance.
			const root = xpathInstances.searchInputXPathInstance(values).root();
			const prototype = Object.getPrototypeOf(root) as XPathNode;
			const children = prototype.children;
			let visited = 0;
			const read = vi.spyOn(prototype, "children").mockImplementation(function (
				this: XPathNode,
				name,
			) {
				const rows = children.call(this, name);
				if (this.instanceId === "search-input:results" && this.name === "input")
					visited += rows.length;
				return rows;
			});
			try {
				expect(
					readSearchScreenConditionsAtOpen(
						fields,
						values,
						SESSION,
						constraintEnvironment(fields),
					),
				).toBeUndefined();
				expect(visited).toBeGreaterThanOrEqual(size);
				return visited;
			} finally {
				read.mockRestore();
			}
		}
		expect(visits(32)).toBeLessThanOrEqual(4 * visits(8));
	});

	it("sends only the referenced answer fields to each pattern check", async () => {
		const when = matchesPattern(input(NAME), "^Ada");
		const prompts = Array.from({ length: 8 }, (_, index) =>
			simpleSearchInputDef(
				testUuid(`phone-pattern-${index}`),
				`phone_${index}`,
				`Phone ${index}`,
				"text",
				"phone",
				{ required: { when } },
			),
		);
		const fields = [name, ...prompts];
		const values = new Map<string, string>(
			prompts.map((prompt) => [prompt.name, "123"] as const),
		);
		values.set(name.name, "Ada");
		const environment = constraintEnvironment(fields);
		const sent: unknown[] = [];
		const evaluateOnDevice = (xpath: SearchScreenXPath) => {
			const { secondary } = searchScreenWorkerInstances(xpath);
			const answers = secondary?.find(
				({ id }) => id === "search-input:results",
			);
			sent.push(answers?.root.children[0].children.map((row) => row.value));
			return evaluatePatternSource(xpath);
		};
		const open = readSearchScreenConditionsAtOpen(
			fields,
			values,
			SESSION,
			environment,
		);
		await open?.(evaluateOnDevice);
		expect(sent).toEqual(prompts.map(() => ["Ada"]));
		sent.length = 0;
		const marks = await searchInputRequiredMarksOnDevice(
			WEB_APPS_RULES,
			fields,
			values,
			SESSION,
			environment,
			{ evaluateOnDevice },
		);
		expect([...marks.values()]).toEqual(prompts.map(() => true));
		expect(sent).toEqual(prompts.map(() => ["Ada"]));
	});

	it.each([8, 64])(
		"builds one answer instance per pass for %i prompts and sees the next edit",
		(size) => {
			const strict = eq(input(SEARCH_MODE), literal("strict"));
			const prompts = Array.from({ length: size }, (_, index) =>
				simpleSearchInputDef(
					testUuid(`phone-check-${index}`),
					`number_${index}`,
					`Number ${index}`,
					"text",
					"phone",
					{
						required: { when: strict },
						validation: { rule: strict, message: "Use strict search" },
					},
				),
			);
			const fields = [mode, ...prompts];
			const environment = constraintEnvironment(fields);
			const config =
				environment.doc.modules[environment.moduleUuid].caseListConfig;
			if (!config) throw new Error("Missing search configuration");
			const values = new Map<string, string>(
				prompts.map((prompt) => [prompt.name, "123"] as const),
			);
			values.set(mode.name, "strict");
			const project = vi.spyOn(runtimeBindings, "searchInputInstanceValues");
			const trees = vi.spyOn(xpathInstances, "searchScreenXPathInstances");
			try {
				expect(
					readSearchScreenConditionsAtOpen(
						fields,
						values,
						SESSION,
						environment,
					),
				).toBeUndefined();
				expect(project).toHaveBeenCalledTimes(1);
				expect(trees).toHaveBeenCalledTimes(1);
				const marks = searchInputRequiredMarks(
					WEB_APPS_RULES,
					fields,
					values,
					SESSION,
					environment,
				);
				expect([...marks.values()]).toEqual(prompts.map(() => true));
				expect(project).toHaveBeenCalledTimes(2);
				expect(trees).toHaveBeenCalledTimes(2);

				values.set(mode.name, "loose");
				const errors = searchInputSubmissionErrors(
					WEB_APPS_RULES,
					config,
					"person",
					values,
					SESSION,
					environment,
				);
				expect([...errors.values()]).toEqual(
					prompts.map(() => "Use strict search"),
				);
				expect(project).toHaveBeenCalledTimes(3);
				expect(trees).toHaveBeenCalledTimes(3);
			} finally {
				trees.mockRestore();
				project.mockRestore();
			}
		},
	);

	it("never raises a constraint for the hidden input itself", () => {
		const marks = searchInputRequiredMarks(
			WEB_APPS_RULES,
			[mode, strictPhone],
			new Map(),
			SESSION,
			constraintEnvironment([mode, strictPhone]),
		);
		expect(marks.has("search_mode")).toBe(false);
	});

	it("sends only the trees each pattern reads at opening and on a field change", async () => {
		const worker = matchesPattern(sessionContext("username"), "^ash");
		const answer = matchesPattern(input(NAME), "^Ada");
		const fields = [
			{ ...name, required: { when: worker } },
			{ ...phone, required: { when: answer } },
			{ ...ssn, required: { when: and(worker, answer) } },
		];
		const environment = constraintEnvironment(fields);
		const values = new Map([["name", "Ada"]]);
		const sent: (string | null)[][] = [];
		const evaluateOnDevice = (xpath: SearchScreenXPath) => {
			const { secondary } = searchScreenWorkerInstances(xpath);
			sent.push((secondary ?? []).map(({ id }) => id).sort());
			return evaluatePatternSource(xpath);
		};
		const expected = [
			["commcaresession"],
			["search-input:results"],
			["commcaresession", "search-input:results"],
		];
		const open = readSearchScreenConditionsAtOpen(
			fields,
			values,
			SESSION,
			environment,
		);
		await open?.(evaluateOnDevice);
		expect(sent).toEqual(expected);
		sent.length = 0;
		const marks = await searchInputRequiredMarksOnDevice(
			WEB_APPS_RULES,
			fields,
			values,
			SESSION,
			environment,
			{ evaluateOnDevice },
		);
		expect([...marks.values()]).toEqual([true, true, true]);
		expect(sent).toEqual(expected);
	});

	it("shares restored cases across pattern checks and omits them from unrelated checks", async () => {
		const strict = matchesPattern(input(SEARCH_MODE), "^strict$");
		const empty = eq(
			count({ kind: "cases", source: "casedb", where: [] }),
			literal(0),
		);
		const fields = [
			mode,
			{ ...name, required: { when: and(strict, empty) } },
			{ ...phone, required: { when: strict } },
			{ ...ssn, required: { when: and(strict, empty) } },
		];
		const requests: SearchScreenXPath[] = [];
		const marks = await searchInputRequiredMarksOnDevice(
			WEB_APPS_RULES,
			fields,
			new Map(),
			SESSION,
			{
				...constraintEnvironment(fields),
				caseDatabase: { rows: [], indices: [] },
			},
			{
				evaluateOnDevice: (xpath) => {
					requests.push(xpath);
					return evaluatePatternSource(xpath);
				},
			},
		);
		expect([...marks]).toEqual([
			["name", true],
			["phone", true],
			["ssn", true],
		]);
		const [first, middle, last] = requests.map(({ instances }) => instances);
		expect(first.has("casedb")).toBe(true);
		expect(middle.has("casedb")).toBe(false);
		expect(last.get("casedb")).toBe(first.get("casedb"));
		expect(middle.get("search-input:results")).toBe(
			first.get("search-input:results"),
		);
	});
});

function constraintEnvironment(searchInputs: readonly SearchInputDef[]) {
	const doc = buildDoc({
		caseTypes: [
			{
				name: "person",
				properties: [
					{ name: "phone", label: "Phone", data_type: "text" },
					{ name: "ssn", label: "SSN", data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([]),
					searchInputs: [...searchInputs],
				},
			},
		],
	});
	return { doc, moduleUuid: doc.moduleOrder[0] };
}
