import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { choiceRow } from "@/lib/__tests__/caseChoiceFixture";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import type { CaseRow } from "@/lib/case-store";
import type { SearchInputDef } from "@/lib/domain";
import {
	COMMCARE_SEARCH_INVALID_MESSAGE,
	hiddenSearchInputDef,
	SEARCH_INPUT_REQUIRED_DEFAULT_MESSAGE,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	and,
	count,
	eq,
	gt,
	input,
	isBlank,
	literal,
	lte,
	matchesPattern,
	not,
	prop,
	sessionContext,
	term,
} from "@/lib/domain/expression";
import {
	ANDROID_RULES,
	WEB_APPS_RULES,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { evaluateAsync } from "../../xpath/asyncEvaluator";
import { toBoolean } from "../../xpath/coerce";
import type { PreviewSearchSessionValues } from "../identity";
import { searchForBlankKey } from "../runtimeBindings";
import {
	type SearchScreenXPath,
	searchConstraintsReadRestoredCases,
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
	searchInputSubmissionErrorsOnDevice,
} from "../searchInputValidation";
import {
	openSearchRunState,
	untouchedSearchAnswers,
	webSearchOpeningState,
} from "../searchRunState";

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
		const blank = new Map([[searchForBlankKey("phone"), "true"]]);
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

it("casts zero or one restored case node as false and reports a plural cast at Search entry", () => {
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
	const fields: SearchInputDef[] = [
		{
			...name,
			required: {
				when: eq(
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
	function required(rows: CaseRow[]) {
		return searchInputRequiredMarks(
			WEB_APPS_RULES,
			fields,
			new Map(),
			SESSION,
			{
				...environment,
				caseDatabase: { rows, indices: [] },
			},
		).get("name");
	}
	expect(required([])).toBe(false);
	expect(required([missing, blank])).toBe(false);
	expect(required([blank, missing])).toBe(true);
	expect(required([nonblank, blank])).toBe(false);
	expect(required([outside, blank])).toBe(false);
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
	/* Android's search screen draws no required marks and runs no field
	 * checks (no reader of `QueryPrompt`'s `required` or `validation` in
	 * commcare-android), so Search runs whatever was typed. */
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
