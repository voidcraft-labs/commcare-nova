import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import {
	and,
	arith,
	between,
	coalesce,
	concat,
	count,
	double,
	type Expression,
	eq,
	gt,
	ifExpr,
	input,
	isBlank,
	isIn,
	literal,
	neq,
	not,
	or,
	prop,
	switchCase,
	switchExpr,
	term,
	visitColumnOutputs,
} from "../expression";
import { calculatedColumn, simpleSearchInputDef } from "../modules";
import { contentRunsOn } from "../platformUses";
import {
	calculationForLocalCase,
	readsOnlySearchAnswers,
	readsSearchInstance,
	resolveSearchResultDetailText,
	searchResultAlwaysReadsAnswer,
	searchResultCalculationCanRun,
	searchResultDetailColumns,
} from "../searchResultDetail";

const prompt = testUuid("result-detail-prompt");
const columnUuid = testUuid("result-detail-column");
const branch = { inputUuid: prompt, prefix: "entered=[", suffix: "]" };
const column = calculatedColumn(
	columnUuid,
	"Entered value",
	term(literal("local row")),
	{
		notOnList: true,
		visibleInList: false,
	},
);
const doc = buildDoc({
	modules: [
		{
			name: "Patients",
			caseType: "patient",
			caseSearchConfig: {},
			caseListConfig: {
				columns: [column],
				listColumnOrder: [column.uuid],
				detailColumnOrder: [column.uuid],
				searchInputs: [
					simpleSearchInputDef(prompt, "marker", "Marker", "text", "case_name"),
				],
			},
			forms: [
				{
					name: "Visit",
					type: "followup",
					fields: [{ id: "note", kind: "text" }],
				},
			],
		},
	],
});
const module = doc.modules[doc.moduleOrder[0]];
const config = module.caseListConfig;
if (!config) throw new Error("The fixture needs its own Search.");
const web = {
	appSettings: { ...doc.appSettings, runsOnlyOn: "web-apps" as const },
};

describe("Search result calculation platforms", () => {
	const answer = term(input(prompt));
	const two = term(literal(2));
	const selected = eq(literal(1), literal(1));
	const row = eq(prop("patient", "case_name"), literal("Ada"));
	const submitted = eq(input(prompt), literal("Ada"));

	it("distinguishes a result join from a query over local cases", () => {
		const related = prop("household", "case_name", {
			kind: "ancestor",
			via: [{ identifier: "parent" }],
		});
		const present = eq(related, literal("Green"));
		const local = (where: Expression) =>
			count({ kind: "cases", source: "casedb", where: [where] });
		expect(readsSearchInstance(term(related))).toBe(true);
		expect(readsSearchInstance(row)).toBe(false);
		expect(readsSearchInstance(local(present))).toBe(false);
		expect(readsSearchInstance(local(submitted))).toBe(true);
		expect(
			readsSearchInstance(
				count({ kind: "cases", source: "search-results", where: [row] }),
			),
		).toBe(true);
	});

	it("skips only unreachable Search reads when opening a local case", () => {
		for (const expression of [
			ifExpr(selected, two, answer),
			switchExpr(
				two,
				[switchCase(literal(1), answer), switchCase(literal(2), two)],
				answer,
			),
			{
				kind: "call",
				fn: "cond",
				args: [not(selected), answer, selected, two, submitted, answer, answer],
			},
			or(row, selected, submitted),
			and(row, not(selected), submitted),
			between(two, { lower: literal(3), upper: answer }),
		] satisfies Expression[]) {
			expect(readsOnlySearchAnswers(expression)).toBe(true);
			expect(readsSearchInstance(expression)).toBe(false);
			const local = calculationForLocalCase(expression);
			if (!local) throw new Error("A dead branch required a Search.");
			expect(readsOnlySearchAnswers(local)).toBe(false);
			expect(readsOnlySearchAnswers(expression)).toBe(true);
		}
		for (const expression of [
			ifExpr(row, two, answer),
			ifExpr(eq(coalesce(two, answer), two), two, two),
			or(row, submitted),
			and(row, submitted),
			between(two, { lower: two, upper: answer }),
		])
			expect(readsSearchInstance(expression)).toBe(true);
	});

	it("keeps the reads before a decisive clause and skips only the unavailable arm", () => {
		for (const [test, chosen] of [
			[or(row, selected), true],
			[and(row, not(selected)), false],
			[
				between(two, {
					lower: term(prop("patient", "score")),
					upper: literal(1),
				}),
				false,
			],
			[isIn(literal("1970-01-01"), literal(0), literal("1970-01-01")), true],
		] as const) {
			const skipped = ifExpr(
				test,
				chosen ? two : answer,
				chosen ? answer : two,
			);
			expect(readsSearchInstance(skipped)).toBe(false);
			expect(calculationForLocalCase(skipped)).toMatchObject({ cond: test });
			const needed = ifExpr(test, chosen ? answer : two, chosen ? two : answer);
			expect(searchResultAlwaysReadsAnswer(needed)).toBe(true);
			expect(readsSearchInstance(needed)).toBe(true);
		}
		const required = ifExpr(or(submitted, selected), two, two);
		expect(searchResultAlwaysReadsAnswer(required)).toBe(true);
		expect(calculationForLocalCase(required)).toBeUndefined();
	});

	it("requires an available Search action for both guarded and direct reads", () => {
		const use = (expression: Expression, searchOnly = false) => ({
			...column,
			searchResultCalculation: {
				expression,
				...(searchOnly && { searchOnly: true as const }),
			},
		});
		const sometimes = ifExpr(row, two, answer);
		const matches = count({
			kind: "cases",
			source: "search-results",
			where: [],
		});
		const hidden = {
			...module,
			caseSearchConfig: {
				searchButtonDisplayCondition: { kind: "match-none" as const },
			},
		};
		const visible = {
			...module,
			caseSearchConfig: {
				searchButtonDisplayCondition: { kind: "match-all" as const },
			},
		};
		const localFirst = {
			...module,
			caseSearchConfig: { workflow: "listFirst" as const },
		};
		const unreachable = use(ifExpr(selected, two, answer));
		expect(searchResultCalculationCanRun(hidden, unreachable)).toBe(true);
		expect(searchResultCalculationCanRun(localFirst, unreachable)).toBe(false);
		for (const expression of [sometimes, matches]) {
			for (const searchOnly of [false, true]) {
				expect(
					searchResultCalculationCanRun(hidden, use(expression, searchOnly)),
				).toBe(false);
				expect(
					searchResultCalculationCanRun(
						localFirst,
						use(expression, searchOnly),
					),
				).toBe(false);
				expect(
					searchResultCalculationCanRun(visible, use(expression, searchOnly)),
				).toBe(true);
			}
		}
		expect(
			resolveSearchResultDetailText(web, hidden, column, branch),
		).toBeUndefined();
		expect(
			resolveSearchResultDetailText(web, visible, column, branch),
		).toMatchObject({ inputUuid: prompt });
		expect(
			resolveSearchResultDetailText(web, hidden, column, { text: "Found" }),
		).toMatchObject({ text: "Found" });
		expect(
			searchResultCalculationCanRun(
				hidden,
				use(ifExpr(row, two, term(literal("Other")))),
			),
		).toBe(true);
	});

	it("keeps the selected case calculation off a tab showing another set of rows", () => {
		const tab = {
			uuid: testUuid("visits"),
			startColumnUuid: columnUuid,
			title: "Visits",
		};
		const calculation = {
			...column,
			searchResultCalculation: { expression: answer },
		};
		for (const records of [false, true]) {
			const menu = {
				...module,
				caseListConfig: {
					...config,
					columns: [calculation],
					detailTabs: [
						{
							...tab,
							...(records && {
								rowSource: { kind: "children" as const, caseType: "visit" },
							}),
						},
					],
				},
			};
			expect(searchResultCalculationCanRun(menu, calculation)).toBe(!records);
		}
	});

	it("follows the first matching if, cond or switch test before requiring an answer", () => {
		const choose = (on: Expression) =>
			switchExpr(
				on,
				[switchCase(literal("A"), two), switchCase(literal("B"), answer)],
				two,
			);
		expect(searchResultAlwaysReadsAnswer(ifExpr(selected, answer, two))).toBe(
			true,
		);
		expect(searchResultAlwaysReadsAnswer(ifExpr(selected, two, answer))).toBe(
			false,
		);
		expect(searchResultAlwaysReadsAnswer(choose(term(literal("B"))))).toBe(
			true,
		);
		expect(searchResultAlwaysReadsAnswer(choose(term(literal("A"))))).toBe(
			false,
		);
		expect(
			searchResultAlwaysReadsAnswer(choose(term(prop("patient", "case_name")))),
		).toBe(false);
		expect(
			searchResultAlwaysReadsAnswer({
				kind: "call",
				fn: "cond",
				args: [not(selected), two, selected, answer, two],
			}),
		).toBe(true);
		expect(
			searchResultAlwaysReadsAnswer({
				kind: "call",
				fn: "cond",
				args: [row, two, submitted, answer, two],
			}),
		).toBe(false);
	});

	it("follows fixed numeric guards without guessing a row or a worker’s day number", () => {
		const one = term(literal(1));
		const numeric = (value: Expression): Expression => ({
			kind: "call",
			fn: "number",
			args: [value],
		});
		const equal = eq(numeric(one), one);
		const nan = arith("div", term(literal(0)), term(literal(0)));
		for (const guard of [
			equal,
			eq(arith("-", two, one), numeric(term(literal("1")))),
			gt(double(term(literal("2"))), one),
			eq(arith("+", one, term(literal(1e-13))), one),
			neq(nan, nan),
			neq(numeric(term(literal("1-2"))), one),
			eq(coalesce(numeric(term(literal("2026-02-29"))), one), one),
			eq(coalesce(nan, one), one),
			eq(
				concat(one, { kind: "call", fn: "cond", args: [equal, two, one] }),
				literal("12"),
			),
		]) {
			expect(searchResultAlwaysReadsAnswer(ifExpr(guard, answer, two))).toBe(
				true,
			);
			expect(searchResultAlwaysReadsAnswer(ifExpr(guard, two, answer))).toBe(
				false,
			);
		}
		expect(
			searchResultAlwaysReadsAnswer(
				switchExpr(numeric(one), [switchCase(literal(1), answer)], two),
			),
		).toBe(true);
		expect(searchResultAlwaysReadsAnswer(and(equal, submitted))).toBe(true);
		for (const value of [
			term(prop("patient", "case_name")),
			term(literal("1970-01-01")),
		]) {
			const guard = eq(numeric(value), literal(0));
			expect(searchResultAlwaysReadsAnswer(ifExpr(guard, answer, two))).toBe(
				false,
			);
			expect(searchResultAlwaysReadsAnswer(ifExpr(guard, two, answer))).toBe(
				false,
			);
		}
	});

	it("follows folded column guards before requiring Search answers on Android", () => {
		const guards: [Expression, boolean][] = [
			[between(two, { lower: literal(1), upper: literal(3) }), true],
			[between(two, { lower: two }), true],
			[between(two, { upper: two, upperInclusive: false }), false],
			// The lower bound fails, so the prompt in the upper bound is skipped.
			[
				between(two, { lower: two, lowerInclusive: false, upper: answer }),
				false,
			],
			[isIn(two, literal(1), literal(2)), true],
			// A numeric candidate coerces the subject for that equality alone.
			[isIn(literal("02"), literal(1), literal("2")), false],
			[isIn(literal("02"), literal("2"), literal(2)), true],
			[{ ...isBlank(literal("")), spelling: "string-equals-empty" }, true],
			[isBlank(literal(null)), true],
			[isBlank(literal(0)), false],
			[isBlank(literal(" ")), false],
			[
				eq(
					{ kind: "call", fn: "string-length", args: [term(literal("😀"))] },
					two,
				),
				true,
			],
		];
		for (const [guard, chosen] of guards) {
			const reads = (a: Expression, b: Expression) =>
				searchResultAlwaysReadsAnswer(ifExpr(guard, a, b));
			expect(reads(answer, two), JSON.stringify(guard)).toBe(chosen);
			expect(reads(two, answer), JSON.stringify(guard)).toBe(!chosen);
		}
		for (const guard of [
			isBlank(prop("patient", "case_name")),
			isIn(literal("1970-01-01"), literal(0), literal(1)),
			between(two, {
				lower: literal(1),
				upper: term(prop("patient", "score")),
			}),
		]) {
			expect(searchResultAlwaysReadsAnswer(ifExpr(guard, answer, two))).toBe(
				false,
			);
			expect(searchResultAlwaysReadsAnswer(ifExpr(guard, two, answer))).toBe(
				false,
			);
		}
	});

	it("reads the subject of a switch or folded column guards once across many cases", () => {
		function readsFor(caseCount: number) {
			let reads = 0;
			const subject = concat(
				term({
					kind: "literal",
					get value() {
						reads++;
						return "A";
					},
				}),
				term(literal("B")),
			);
			const expression = switchExpr(
				subject,
				[
					switchCase(literal("A"), two),
					...Array.from({ length: caseCount }, (_, index) =>
						switchCase(literal(String(index)), two),
					),
					switchCase(literal("AB"), answer),
				],
				two,
			);
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(true);
			const outputs: Expression[] = [];
			visitColumnOutputs(expression, (value) => outputs.push(value));
			expect(outputs).toEqual([answer]);
			const membership = isIn(
				subject,
				literal("A"),
				...Array.from({ length: caseCount }, (_, index) => literal(index)),
				literal("AB"),
			);
			expect(
				searchResultAlwaysReadsAnswer(ifExpr(membership, answer, two)),
			).toBe(true);
			return reads;
		}
		const few = readsFor(1);
		expect(few).toBeGreaterThan(0);
		expect(readsFor(100)).toBe(few);
	});

	it("short-circuits boolean tests but evaluates even unused coalesce arguments", () => {
		expect(searchResultAlwaysReadsAnswer(and(selected, submitted))).toBe(true);
		expect(searchResultAlwaysReadsAnswer(or(selected, submitted))).toBe(false);
		expect(searchResultAlwaysReadsAnswer(and(row, submitted))).toBe(false);
		expect(searchResultAlwaysReadsAnswer(or(not(selected), submitted))).toBe(
			true,
		);
		expect(searchResultAlwaysReadsAnswer(coalesce(two, answer))).toBe(true);
		const range = (lower: number) =>
			between(two, { lower: literal(lower), upper: answer });
		expect(searchResultAlwaysReadsAnswer(range(3))).toBe(false);
		expect(searchResultAlwaysReadsAnswer(range(1))).toBe(true);
		expect(
			searchResultAlwaysReadsAnswer({
				kind: "multi-select-contains",
				property: prop("patient", "tags"),
				quantifier: "any",
				values: [literal("local"), answer],
			}),
		).toBe(false);
	});

	it("keeps a separate Search on Web Apps when a local opening can read its results or answers", () => {
		const platforms = (
			expression: Expression,
			route: "standalone" | "inline" | "with-local",
		) =>
			contentRunsOn(
				editDoc(doc, (draft) => {
					const menu = draft.modules[module.uuid];
					if (route === "inline")
						menu.caseSearchConfig = { formsReadSearch: true };
					const detail = menu.caseListConfig?.columns[0];
					if (detail?.kind !== "calculated") throw new Error("Missing column.");
					detail.searchResultCalculation = {
						expression,
						...(route !== "with-local" && { searchOnly: true }),
					};
				}),
			);
		const mixed = ifExpr(row, answer, two);
		const roster = count({
			kind: "cases",
			source: "search-results",
			where: [],
		});
		for (const value of [
			mixed,
			roster,
			ifExpr(row, answer, term(literal("Other"))),
		]) {
			expect(platforms(value, "standalone")).toEqual(["web-apps"]);
			expect(platforms(value, "inline")).toEqual(["web-apps", "android"]);
			expect(platforms(value, "with-local")).toEqual(["web-apps"]);
		}
		for (const value of [
			row,
			ifExpr(selected, two, roster),
			ifExpr(selected, two, answer),
		])
			expect(platforms(value, "with-local")).toEqual(["web-apps", "android"]);
		expect(platforms(ifExpr(selected, answer, two), "inline")).toEqual([
			"web-apps",
		]);
		expect(platforms(ifExpr(selected, answer, two), "with-local")).toEqual([
			"web-apps",
		]);
	});
});

describe("Search result Detail text", () => {
	it("loads submitted answers on Web Apps alone when a calculation runs on both platforms", () => {
		const calculation = {
			...column,
			searchResultCalculation: {
				expression: ifExpr(
					eq(prop("patient", "case_name"), literal("Ada")),
					term(input(prompt)),
					term(literal(2)),
				),
			},
		};
		const menu = {
			...module,
			caseSearchConfig: { formsReadSearch: true as const },
			caseListConfig: { ...config, columns: [calculation] },
		};
		expect(searchResultDetailColumns(doc, menu, "web-apps")).toMatchObject([
			{ columnUuid, inputUuids: [prompt], onList: false, onDetail: true },
		]);
		expect(searchResultDetailColumns(doc, menu, "android")).toMatchObject([
			{ columnUuid, inputUuids: [], onList: false, onDetail: true },
		]);
		expect(searchResultDetailColumns(web, menu, "android")).toEqual([]);
	});

	it("rechecks a changed prompt list and refuses a shared request key", () => {
		const searchInputs = [
			simpleSearchInputDef(prompt, "tag", "Tag", "text", "case_name"),
		];
		const menu = { ...module, caseListConfig: { ...config, searchInputs } };
		const resolve = () =>
			resolveSearchResultDetailText(web, menu, column, branch);
		expect(resolve()).toMatchObject({ inputName: "tag", inputUuid: prompt });
		searchInputs[0].name = "code";
		expect(resolve()).toMatchObject({ inputName: "code", inputUuid: prompt });
		searchInputs.push(
			simpleSearchInputDef(
				testUuid("other"),
				"code",
				"Code",
				"text",
				"external_id",
			),
		);
		expect(resolve()).toBeUndefined();
	});

	it("binds the stable prompt ID against its current wire name", () => {
		expect(resolveSearchResultDetailText(web, module, column, branch)).toEqual({
			inputName: "marker",
			inputUuid: prompt,
			prefix: "entered=[",
			suffix: "]",
			localText: "local row",
		});
		expect(
			resolveSearchResultDetailText(
				web,
				{
					...module,
					caseListConfig: {
						...config,
						searchInputs: [
							simpleSearchInputDef(
								prompt,
								"renamed",
								"Marker",
								"text",
								"case_name",
							),
						],
					},
				},
				column,
				branch,
			),
		).toMatchObject({ inputName: "renamed" });
	});
	it("addresses a related-property Search prompt by its physical path", () => {
		const related = simpleSearchInputDef(
			prompt,
			"clinic_village",
			"Clinic village",
			"text",
			"village",
			{
				matching: "project-space",
				via: { kind: "ancestor", via: [{ identifier: "host" }] },
			},
		);
		expect(
			resolveSearchResultDetailText(
				web,
				{ ...module, caseListConfig: { ...config, searchInputs: [related] } },
				column,
				branch,
			),
		).toMatchObject({ inputName: "host/village", inputUuid: prompt });
	});
	it("withholds ordinary list, inline and both-platform cases", () => {
		expect(
			resolveSearchResultDetailText(doc, module, column, branch),
		).toBeUndefined();
		expect(
			resolveSearchResultDetailText(
				web,
				{ ...module, caseSearchConfig: { workflow: "listFirst" } },
				column,
				branch,
			),
		).toBeUndefined();
		expect(
			resolveSearchResultDetailText(
				web,
				{ ...module, caseSearchConfig: { formsReadSearch: true } },
				column,
				branch,
			),
		).toBeUndefined();
		expect(
			resolveSearchResultDetailText(
				web,
				module,
				{ ...column, notOnList: undefined },
				branch,
			),
		).toBeUndefined();
		expect(
			resolveSearchResultDetailText(web, module, column, {
				...branch,
				inputUuid: testUuid("other"),
			}),
		).toBeUndefined();
	});
});
