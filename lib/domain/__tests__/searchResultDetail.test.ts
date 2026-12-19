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
	gte,
	ifExpr,
	input,
	isBlank,
	isIn,
	literal,
	lt,
	match,
	neq,
	not,
	or,
	prop,
	qualifiedLiteral,
	selfPath,
	subcasePath,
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
	const resultRows = (...where: Expression[]) => ({
		kind: "cases" as const,
		source: "search-results" as const,
		where,
	});
	const platforms = (
		expression: Expression,
		route: "standalone" | "inline" | "with-local" | "ordinary",
	) =>
		contentRunsOn(
			editDoc(doc, (draft) => {
				const menu = draft.modules[module.uuid];
				if (route === "inline" || route === "ordinary")
					menu.caseSearchConfig = { formsReadSearch: true };
				const detail = menu.caseListConfig?.columns[0];
				if (detail?.kind !== "calculated") throw new Error("Missing column.");
				if (route === "ordinary") detail.expression = expression;
				else
					detail.searchResultCalculation = {
						expression,
						...(route !== "with-local" && { searchOnly: true }),
					};
			}),
		);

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

	it("requires answers in self counts on both inline calculation routes", () => {
		const label = (condition: Expression) =>
			ifExpr(
				eq(count(selfPath(), condition), literal(1)),
				term(literal("Matched")),
				term(literal(0)),
			);
		for (const condition of [submitted, and(selected, submitted)]) {
			const expression = label(condition);
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(true);
			expect(calculationForLocalCase(expression)).toBeUndefined();
			for (const route of ["inline", "ordinary"] as const)
				expect(platforms(expression, route)).toEqual(["web-apps"]);
		}
		for (const condition of [and(row, submitted), or(selected, submitted)]) {
			const expression = label(condition);
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(false);
			for (const route of ["inline", "ordinary"] as const)
				expect(platforms(expression, route)).toEqual(["web-apps", "android"]);
		}
	});

	it("folds self counts without erasing their evaluated conditions", () => {
		const one = literal(1);
		for (const test of [
			eq(count(selfPath()), one),
			eq(count(selfPath(), selected), one),
			eq(count(selfPath(), not(selected)), literal(0)),
		]) {
			expect(searchResultAlwaysReadsAnswer(ifExpr(test, answer, two))).toBe(
				true,
			);
			expect(readsSearchInstance(ifExpr(test, two, answer))).toBe(false);
		}
		const evaluated = eq(count(selfPath(), or(submitted, selected)), one);
		expect(searchResultAlwaysReadsAnswer(ifExpr(evaluated, two, answer))).toBe(
			true,
		);
		const dynamic = eq(count(selfPath(), row), one);
		const unresolved = eq(
			count(
				selfPath(),
				eq(
					{
						kind: "call",
						fn: "sin",
						args: [two],
					},
					literal(0),
				),
			),
			one,
		);
		expect(platforms(ifExpr(dynamic, answer, two), "inline")).toEqual([
			"web-apps",
			"android",
		]);
		expect(platforms(ifExpr(unresolved, answer, two), "inline")).toEqual([
			"web-apps",
		]);
	});

	it("follows only the reached predicates on the displayed Search roster", () => {
		for (const expression of [
			count(resultRows(submitted)),
			count(resultRows(selected, submitted)),
			count({
				...resultRows(submitted),
				includeRelatedSearchRows: true,
				first: true,
			}),
			count({
				kind: "project",
				of: resultRows(submitted),
				value: prop("patient", "case_name"),
			}),
		]) {
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(true);
			expect(platforms(expression, "inline")).toEqual(["web-apps"]);
		}
		for (const expression of [
			count(resultRows(not(selected), submitted)),
			count(resultRows(row, submitted)),
			count(resultRows(or(selected, submitted))),
		]) {
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(false);
			expect(platforms(expression, "inline")).toEqual(["web-apps", "android"]);
		}
		// No guarantee of a row in another query, the local database or a link.
		for (const expression of [
			count({ ...resultRows(submitted), supplier: testUuid("other-search") }),
			count({ kind: "cases", source: "casedb", where: [submitted] }),
			count(subcasePath("parent", "visit"), submitted),
		])
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(false);
	});

	it("defers unused Search roster predicates but evaluates every fallback", () => {
		const projected: Expression = {
			kind: "project",
			of: { ...resultRows(submitted), first: true },
			value: prop("patient", "case_name"),
		};
		const ready = term(literal("Ready"));
		const blank = term(literal(""));
		for (const expression of [
			coalesce(ready, projected),
			coalesce(term(prop("patient", "case_name")), projected),
			coalesce(ready, ifExpr(selected, projected, answer)),
			coalesce(
				ready,
				switchExpr(two, [switchCase(literal(2), projected)], answer),
			),
			coalesce(ready, {
				kind: "call",
				fn: "cond",
				args: [selected, projected, answer],
			}),
			coalesce(ready, coalesce(blank, projected)),
			coalesce(ready, { kind: "call", fn: "substr", args: [blank, projected] }),
		]) {
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(false);
			expect(platforms(expression, "inline")).toEqual(["web-apps", "android"]);
			expect(platforms(expression, "with-local")).toEqual(["web-apps"]);
		}
		for (const expression of [
			coalesce(blank, projected),
			coalesce(projected, ready),
			coalesce(ready, answer),
			coalesce(ready, count(selfPath(), submitted)),
			coalesce(ready, count(projected)),
			coalesce(ready, { kind: "call", fn: "string", args: [projected] }),
			coalesce(ready, ifExpr(submitted, projected, blank)),
			coalesce(ready, coalesce(projected, blank)),
			coalesce(ready, { kind: "call", fn: "substr", args: [ready, projected] }),
			coalesce(ready, {
				kind: "call",
				fn: "substr",
				args: [blank, count(projected)],
			}),
		]) {
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(true);
			expect(platforms(expression, "inline")).toEqual(["web-apps"]);
		}
	});

	it("respects the different contexts of leading Results attribute comparisons", () => {
		const id = prop("patient", "case_id");
		const different = neq(id, prop("patient", "case_id"));
		const same = eq(id, prop("patient", "case_id"));
		const sameStatus = eq(prop("patient", "status"), prop("patient", "status"));
		const all = (...where: Expression[]) => ({
			...resultRows(...where),
			includeRelatedSearchRows: true as const,
		});
		const foundNone = (rows: Expression) =>
			ifExpr(eq(count(rows), literal(0)), answer, two);
		// The right side can name the displayed case and the left another
		// case, even after an earlier attribute filter.
		for (const expression of [
			foundNone(all(different)),
			foundNone(all(eq(id, literal("other")), different)),
			count(all(sameStatus, different, submitted)),
			count(all(eq(id, literal("other")), same, submitted)),
			ifExpr(gt(count(all(sameStatus)), literal(1)), answer, two),
			ifExpr(gt(count(all(same, row)), literal(0)), answer, two),
		]) {
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(false);
			expect(platforms(expression, "inline")).toEqual(["web-apps", "android"]);
		}
		// Batch equality on the same required attribute retains at least
		// the displayed case. A leading row test, including the implicit
		// related-row exclusion, makes both operands refer to the candidate.
		for (const expression of [
			count(all(same, submitted)),
			count(all(sameStatus, same, submitted)),
			ifExpr(gt(count(all(same, sameStatus)), literal(0)), answer, two),
			foundNone(resultRows(different)),
			foundNone(all(selected, different)),
			foundNone(
				all(eq(id, concat(term(literal("A")), term(literal("B")))), different),
			),
			foundNone(all(different, not(selected))),
			count(all(selected, same, submitted)),
			count(all(eq(id, answer))),
		]) {
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(true);
			expect(platforms(expression, "inline")).toEqual(["web-apps"]);
		}
	});

	it("knows a displayed Search roster is nonempty without assuming its size", () => {
		const size = count(resultRows());
		const zero = literal(0);
		for (const test of [
			gt(size, zero),
			lt(zero, size),
			neq(size, zero),
			gt(
				count({
					kind: "project",
					of: resultRows(),
					value: prop("patient", "case_name"),
				}),
				zero,
			),
			gte(count(resultRows(selected)), literal(1)),
			eq(count(resultRows(not(selected))), zero),
			eq(count({ ...resultRows(), first: true }), literal(1)),
			eq(
				count({
					...resultRows(),
					includeRelatedSearchRows: true,
					currentSearchResultRow: true,
				}),
				literal(1),
			),
		]) {
			const blocked = ifExpr(test, answer, two);
			const safe = ifExpr(test, two, answer);
			expect(searchResultAlwaysReadsAnswer(blocked)).toBe(true);
			expect(platforms(blocked, "inline")).toEqual(["web-apps"]);
			expect(platforms(safe, "inline")).toEqual(["web-apps", "android"]);
			// Even the safe arm requires the roster in order to run its test.
			expect(platforms(safe, "with-local")).toEqual(["web-apps"]);
		}
		expect(
			searchResultAlwaysReadsAnswer(
				switchExpr(size, [switchCase(zero, two)], answer),
			),
		).toBe(true);
		for (const test of [
			eq(size, literal(1)),
			gt(size, literal(1)),
			eq({ kind: "call", fn: "string", args: [size] }, literal("1")),
			gt(count(resultRows(row)), zero),
			gt(count({ ...resultRows(), restoredPosition: 2 }), zero),
			gt(
				count({
					kind: "project",
					of: resultRows(),
					value: prop("patient", "external_id"),
				}),
				zero,
			),
		]) {
			expect(searchResultAlwaysReadsAnswer(ifExpr(test, answer, two))).toBe(
				false,
			);
			expect(platforms(ifExpr(test, answer, two), "inline")).toEqual([
				"web-apps",
				"android",
			]);
		}
		const other = count({
			...resultRows(),
			supplier: testUuid("other-search"),
		});
		expect(
			searchResultAlwaysReadsAnswer(ifExpr(gt(other, zero), answer, two)),
		).toBe(false);
		expect(
			searchResultAlwaysReadsAnswer(
				ifExpr(row, ifExpr(gt(size, zero), answer, two), two),
			),
		).toBe(false);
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
		for (const searchOnly of [false, true]) {
			const unreachable = use(ifExpr(selected, two, answer), searchOnly);
			expect(searchResultCalculationCanRun(hidden, unreachable)).toBe(true);
			expect(searchResultCalculationCanRun(localFirst, unreachable)).toBe(
				false,
			);
		}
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
			for (const expression of [
				answer,
				count(resultRows(submitted)),
				ifExpr(gt(count(resultRows()), literal(0)), answer, two),
			])
				expect(
					searchResultCalculationCanRun(menu, {
						...calculation,
						searchResultCalculation: { expression },
					}),
				).toBe(!records);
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

	it("keeps only the outcomes a worker can reach without a Search answer", () => {
		const both = and(row, submitted);
		const either = or(row, submitted);
		// Stopping before the answer is possible, but only with one result.
		const guards: [Expression, boolean][] = [
			[both, false],
			[either, true],
			[not(both), true],
			[{ kind: "call", fn: "boolean", args: [either] }, true],
			[ifExpr(row, submitted, not(selected)), false],
			[between(two, { lower: prop("patient", "score"), upper: answer }), false],
			[count(selfPath(), either), true],
			[eq(count(selfPath(), both), literal(1)), false],
			[lt(literal(0), count(selfPath(), either)), true],
			[eq(selected, both), false],
			[neq(either, not(selected)), true],
		];
		for (const [guard, reachable] of guards) {
			const blocked = ifExpr(
				guard,
				reachable ? answer : two,
				reachable ? two : answer,
			);
			const safe = ifExpr(
				guard,
				reachable ? two : answer,
				reachable ? answer : two,
			);
			expect(searchResultAlwaysReadsAnswer(guard)).toBe(false);
			expect(searchResultAlwaysReadsAnswer(blocked)).toBe(true);
			expect(searchResultAlwaysReadsAnswer(safe)).toBe(false);
			for (const route of ["inline", "ordinary"] as const) {
				expect(platforms(blocked, route)).toEqual(["web-apps"]);
				expect(platforms(safe, route)).toEqual(["web-apps", "android"]);
			}
		}
		for (const expression of [
			and(either, submitted),
			or(both, submitted),
			ifExpr(eq(both, or(submitted, selected)), two, answer),
			{ kind: "call", fn: "cond", args: [both, two, answer] },
			count(resultRows(either, submitted)),
		] satisfies Expression[]) {
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(true);
			expect(platforms(expression, "inline")).toEqual(["web-apps"]);
		}
		expect(
			searchResultAlwaysReadsAnswer(count(resultRows(both, submitted))),
		).toBe(false);
	});

	it("uses the only answer-free value in comparisons, membership and switches", () => {
		const north = term(literal("North"));
		const south = term(literal("South"));
		const name = term(prop("patient", "case_name"));
		const village = ifExpr(row, answer, south);
		const size = count(selfPath(), and(row, submitted));
		const one = literal(1);
		const checks: Expression[] = [
			eq(village, north),
			eq(north, village),
			neq(south, village),
			eq(village, ifExpr(row, answer, north)),
			eq(concat(village, term(literal("!"))), north),
			eq({ kind: "call", fn: "cond", args: [row, answer, south] }, north),
			eq(switchExpr(name, [switchCase(literal("Ada"), answer)], south), north),
			eq(size, one),
			eq(one, size),
			isIn(size, one),
			isIn(village, literal("West"), literal("North")),
		];
		const choices = checks.map(
			(test) =>
				(yes: Expression, no: Expression): Expression =>
					ifExpr(test, yes, no),
		);
		choices.push(
			(yes, no) => switchExpr(size, [switchCase(one, yes)], no),
			(yes, no) => switchExpr(village, [switchCase(literal("North"), yes)], no),
		);
		for (const choose of choices) {
			const blocked = choose(two, answer);
			const safe = choose(answer, two);
			expect(searchResultAlwaysReadsAnswer(blocked)).toBe(true);
			expect(searchResultAlwaysReadsAnswer(safe)).toBe(false);
			for (const route of ["inline", "ordinary"] as const) {
				expect(platforms(blocked, route)).toEqual(["web-apps"]);
				expect(platforms(safe, route)).toEqual(["web-apps", "android"]);
			}
		}
		// Both a changing value and two distinct constants keep the choice open.
		for (const subject of [
			ifExpr(row, answer, name),
			ifExpr(row, north, south),
		]) {
			const test = eq(subject, north);
			for (const value of [
				ifExpr(test, two, answer),
				ifExpr(test, answer, two),
			])
				expect(platforms(value, "inline")).toEqual(["web-apps", "android"]);
		}
	});

	it("checks finite Search choices before comparing or selecting a switch case", () => {
		const north = literal("North");
		const south = literal("South");
		const west = literal("West");
		const village = ifExpr(row, term(north), term(south));
		const name = term(prop("patient", "case_name"));
		const checks: [Expression, boolean][] = [
			[eq(village, west), false],
			[eq(west, village), false],
			[neq(village, west), true],
			[isIn(village, north, south), true],
			[isIn(village, west, literal("East")), false],
			[not(isIn(village, north, south)), false],
			[eq(concat(village, term(literal("!"))), literal("West!")), false],
			[eq(ifExpr(row, term(west), term(literal("East"))), village), false],
			[lt(ifExpr(row, two, term(literal(5))), literal(6)), true],
			[
				eq(
					{ kind: "call", fn: "cond", args: [row, term(north), term(south)] },
					west,
				),
				false,
			],
			[
				eq(
					switchExpr(
						name,
						[switchCase(literal("Ada"), term(north))],
						term(south),
					),
					west,
				),
				false,
			],
		];
		const choices = checks.map(
			([test, result]) =>
				(reached: Expression, missed: Expression): Expression =>
					result
						? ifExpr(test, reached, missed)
						: ifExpr(test, missed, reached),
		);
		choices.push(
			(reached, missed) =>
				switchExpr(village, [switchCase(west, missed)], reached),
			(reached, missed) =>
				switchExpr(
					village,
					[
						switchCase(north, reached),
						switchCase(north, missed),
						switchCase(south, reached),
					],
					missed,
				),
		);
		for (const choose of choices) {
			const blocked = choose(answer, two);
			const safe = choose(two, answer);
			expect(searchResultAlwaysReadsAnswer(blocked)).toBe(true);
			expect(searchResultAlwaysReadsAnswer(safe)).toBe(false);
			for (const route of ["ordinary", "inline"] as const) {
				expect(platforms(blocked, route)).toEqual(["web-apps"]);
				expect(platforms(safe, route)).toEqual(["web-apps", "android"]);
			}
		}
		for (const test of [
			eq(north, village),
			isIn(village, west, south),
			eq(ifExpr(row, name, term(north)), west),
		])
			for (const expression of [
				ifExpr(test, answer, two),
				ifExpr(test, two, answer),
			])
				expect(platforms(expression, "inline")).toEqual([
					"web-apps",
					"android",
				]);
		expect(
			platforms(
				switchExpr(village, [switchCase(north, answer)], two),
				"inline",
			),
		).toEqual(["web-apps", "android"]);
		// A fresh draw can miss North on the first check and South on the next.
		const draw = ifExpr(
			lt({ kind: "call", fn: "random", args: [] }, literal(0.5)),
			term(north),
			term(south),
		);
		for (const expression of [
			switchExpr(
				draw,
				[switchCase(north, answer), switchCase(south, answer)],
				two,
			),
			ifExpr(isIn(draw, north, south), answer, two),
		])
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(false);
	});

	it("checks both bounds against the same stable Search result", () => {
		const one = term(literal(1));
		const five = term(literal(5));
		const range = (subject: Expression) =>
			between(subject, { lower: two, upper: literal(4) });
		const gap = ifExpr(row, one, five);
		const skipped = between(gap, { lower: two, upper: answer });
		for (const test of [
			range(gap),
			eq(count(selfPath(), range(gap)), one),
			between(gap, {
				lower: ifExpr(row, two, term(literal(3))),
				upper: ifExpr(row, term(literal(3)), term(literal(4))),
			}),
			between(ifExpr(row, two, term(literal(4))), {
				lower: two,
				upper: literal(4),
				lowerInclusive: false,
				upperInclusive: false,
			}),
			skipped,
		]) {
			const blocked = ifExpr(test, two, answer);
			const safe = ifExpr(test, answer, two);
			expect(searchResultAlwaysReadsAnswer(blocked)).toBe(true);
			expect(searchResultAlwaysReadsAnswer(safe)).toBe(false);
			for (const route of ["ordinary", "inline"] as const) {
				expect(platforms(blocked, route)).toEqual(["web-apps"]);
				expect(platforms(safe, route)).toEqual(["web-apps", "android"]);
			}
		}
		// One fails before reading the upper bound. Five reaches it.
		expect(searchResultAlwaysReadsAnswer(skipped)).toBe(false);
		expect(
			searchResultAlwaysReadsAnswer(
				between(gap, { lower: one, upper: answer }),
			),
		).toBe(true);
		const draw = lt({ kind: "call", fn: "random", args: [] }, literal(0.5));
		for (const subject of [
			ifExpr(row, one, term(literal(3))),
			ifExpr(draw, one, five),
		]) {
			const test = range(subject);
			for (const expression of [
				ifExpr(test, two, answer),
				ifExpr(test, answer, two),
			])
				expect(platforms(expression, "inline")).toEqual([
					"web-apps",
					"android",
				]);
		}
	});

	it("stops repeated selection tests only when a possible answer reaches them", () => {
		const tags = (text: string) => term(qualifiedLiteral(text, "multi_select"));
		const red = literal("red");
		const blue = literal("blue");
		const green = literal("green");
		const colors = ifExpr(row, tags("red"), tags("blue"));
		const selection = (
			quantifier: "all" | "any",
			property: Expression,
			...values: Extract<
				Expression,
				{ kind: "multi-select-contains" }
			>["values"]
		): Expression => ({
			kind: "multi-select-contains",
			quantifier,
			property,
			values,
		});
		const any = selection("any", colors, red, blue);
		const all = selection("all", colors, red, blue);
		for (const test of [any, not(all)]) {
			const blocked = ifExpr(test, answer, two);
			const safe = ifExpr(test, two, answer);
			expect(searchResultAlwaysReadsAnswer(blocked)).toBe(true);
			expect(searchResultAlwaysReadsAnswer(safe)).toBe(false);
			for (const route of ["ordinary", "inline"] as const) {
				expect(platforms(blocked, route)).toEqual(["web-apps"]);
				expect(platforms(safe, route)).toEqual(["web-apps", "android"]);
			}
		}
		const both = ifExpr(row, tags("red blue"), tags("blue red"));
		const option = (other: string) =>
			ifExpr(
				row,
				term(qualifiedLiteral("red", "single_select")),
				term(qualifiedLiteral(other, "single_select")),
			);
		const either = option("blue");
		const mixed = option("green");
		for (const property of [tags("red blue"), both]) {
			const mustRead = ifExpr(selection("any", property, either), answer, two);
			expect(platforms(mustRead, "inline")).toEqual(["web-apps"]);
			expect(
				searchResultAlwaysReadsAnswer(
					selection("all", property, either, answer),
				),
			).toBe(true);
			expect(
				searchResultAlwaysReadsAnswer(
					selection("any", property, either, answer),
				),
			).toBe(false);
			expect(
				platforms(
					ifExpr(selection("any", property, mixed), answer, two),
					"inline",
				),
			).toEqual(["web-apps", "android"]);
		}
		expect(
			searchResultAlwaysReadsAnswer(
				selection("any", tags("green"), either, answer),
			),
		).toBe(true);
		expect(
			searchResultAlwaysReadsAnswer(
				selection("all", tags("green"), either, answer),
			),
		).toBe(false);
		for (const test of [
			selection("any", colors, green, answer),
			selection("all", both, literal("\tred "), answer),
			selection("any", tags("reddish"), red, answer),
		])
			expect(searchResultAlwaysReadsAnswer(test)).toBe(true);
		for (const test of [
			selection("all", colors, red, blue, answer),
			selection("any", colors, red, blue, answer),
			selection("any", both, red, answer),
		])
			expect(searchResultAlwaysReadsAnswer(test)).toBe(false);
		const draw = lt({ kind: "call", fn: "random", args: [] }, literal(0.5));
		for (const property of [
			ifExpr(draw, tags("red"), tags("blue")),
			term(prop("patient", "tags")),
		])
			expect(
				searchResultAlwaysReadsAnswer(
					ifExpr(selection("any", property, red, blue), answer, two),
				),
			).toBe(false);
	});

	it("bounds work for a finite Search subject as the switch grows", () => {
		function readsFor(size: number) {
			let reads = 0;
			const word = (letter: string) =>
				term({
					kind: "literal",
					get value() {
						reads++;
						return letter.repeat(2000);
					},
				});
			const subject = ifExpr(row, word("A"), word("B"));
			const values = Array.from({ length: size }, (_, i) => literal(i));
			const expression = switchExpr(
				subject,
				[
					switchCase(literal(-1), two),
					...values.map((value) => switchCase(value, two)),
				],
				answer,
			);
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(true);
			expect(
				searchResultAlwaysReadsAnswer(
					ifExpr(isIn(subject, literal(-1), ...values), two, answer),
				),
			).toBe(true);
			return reads;
		}
		const few = readsFor(1);
		expect(few).toBeGreaterThan(0);
		expect(readsFor(100)).toBe(few);

		// An over-budget choice stays open. Never rely on a truncated set.
		const large = switchExpr(
			term(prop("patient", "case_name")),
			[
				switchCase(literal("Ada"), two),
				...Array.from({ length: 20 }, (_, i) =>
					switchCase(literal(String(i)), term(literal(i))),
				),
			],
			term(literal(100)),
		);
		const blockedUnlessLast = ifExpr(eq(large, literal(100)), two, answer);
		expect(platforms(blockedUnlessLast, "inline")).toEqual([
			"web-apps",
			"android",
		]);
	});

	it("requires a prompt when a result must match or read that prompt", () => {
		const present = (...tests: Expression[]) =>
			gt(count(resultRows(...tests)), literal(0));
		const either = or(row, submitted);
		for (const test of [
			present(either),
			lt(literal(0), count(resultRows(either))),
			eq(count(resultRows(and(row, submitted))), literal(0)),
		]) {
			const blocked = ifExpr(test, answer, two);
			expect(searchResultAlwaysReadsAnswer(blocked)).toBe(true);
			expect(platforms(blocked, "inline")).toEqual(["web-apps"]);
			expect(platforms(ifExpr(test, two, answer), "inline")).toEqual([
				"web-apps",
				"android",
			]);
		}
		for (const test of [
			present(row),
			present(row, either),
			gt(count(resultRows(either)), literal(1)),
		])
			expect(platforms(ifExpr(test, answer, two), "inline")).toEqual([
				"web-apps",
				"android",
			]);
	});

	it("reads an answer-free switch subject once across many cases", () => {
		function readsFor(caseCount: number) {
			let reads = 0;
			const subject = ifExpr(
				row,
				answer,
				term({
					kind: "literal",
					get value() {
						reads++;
						return "A".repeat(2048);
					},
				}),
			);
			const expression = switchExpr(
				subject,
				[
					switchCase(literal(-1), two),
					...Array.from({ length: caseCount }, (_, i) =>
						switchCase(literal(i), two),
					),
				],
				answer,
			);
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(true);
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

	it("uses the selected arm of fixed calls before offering Android", () => {
		const abs: Expression = { kind: "call", fn: "abs", args: [two] };
		const prefix = match(term(literal("Ada")), "Ad", "starts-with");
		for (const test of [
			eq(abs, two),
			prefix,
			eq(
				{ kind: "call", fn: "round", args: [term(literal(-2.5))] },
				literal(-2),
			),
			{
				kind: "call",
				fn: "contains",
				args: [term(literal("Ada")), term(literal("da"))],
			},
			{
				kind: "call",
				fn: "ends-with",
				args: [term(literal("Ada")), term(literal("a"))],
			},
		] satisfies Expression[]) {
			const blocked = ifExpr(test, answer, two);
			const safe = ifExpr(test, two, answer);
			expect(searchResultAlwaysReadsAnswer(blocked)).toBe(true);
			expect(readsSearchInstance(safe)).toBe(false);
			for (const route of ["inline", "ordinary"] as const) {
				expect(platforms(blocked, route)).toEqual(["web-apps"]);
				expect(platforms(safe, route)).toEqual(["web-apps", "android"]);
			}
		}
		const hidden = ifExpr(
			match(term(literal("Ada")), "ad", "starts-with"),
			answer,
			two,
		);
		expect(platforms(hidden, "inline")).toEqual(["web-apps", "android"]);
		const live = ifExpr(
			match(prop("patient", "case_name"), "Ad", "starts-with"),
			answer,
			two,
		);
		expect(platforms(live, "inline")).toEqual(["web-apps", "android"]);
	});

	const textChecks = (text: Expression, query: Expression): Expression[] => [
		{ kind: "call", fn: "contains", args: [text, query] },
		{ kind: "call", fn: "ends-with", args: [text, query] },
	];

	it("recognizes text matches that hold for every row", () => {
		const name = prop("patient", "case_name");
		const otherName = term(prop("patient", "case_name"));
		const blank = term(literal(""));
		for (const test of [
			...textChecks(term(name), blank),
			match(name, concat(blank, blank), "starts-with"),
			...textChecks(term(name), otherName),
			match(name, otherName, "starts-with"),
			eq(name, otherName),
			not(neq(name, otherName)),
		]) {
			const blocked = ifExpr(test, answer, two);
			const safe = ifExpr(test, two, answer);
			expect(searchResultAlwaysReadsAnswer(blocked)).toBe(true);
			expect(readsSearchInstance(safe)).toBe(false);
			expect(calculationForLocalCase(safe)).toMatchObject({ cond: test });
			for (const route of ["inline", "ordinary"] as const) {
				expect(platforms(blocked, route)).toEqual(["web-apps"]);
				expect(platforms(safe, route)).toEqual(["web-apps", "android"]);
			}
		}
		for (const key of ["case_id", "case_type", "owner_id", "status"]) {
			const same = eq(prop("patient", key), prop("patient", key));
			expect(searchResultAlwaysReadsAnswer(ifExpr(same, answer, two))).toBe(
				true,
			);
		}
	});

	it("keeps the reads of a text match with a guaranteed outcome", () => {
		const blank = term(literal(""));
		for (const test of [
			...textChecks(answer, blank),
			match(answer, concat(blank, blank), "starts-with"),
		]) {
			const expression = ifExpr(test, two, answer);
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(true);
			expect(calculationForLocalCase(expression)).toBeUndefined();
			for (const route of ["inline", "ordinary"] as const)
				expect(platforms(expression, route)).toEqual(["web-apps"]);
		}
	});

	it("does not infer identity from optional, related or converted properties", () => {
		const name = term(prop("patient", "case_name"));
		const optional = term(prop("patient", "external_id"));
		const related = term(
			prop("patient", "case_name", {
				kind: "ancestor",
				via: [{ identifier: "parent" }],
			}),
		);
		for (const test of [
			eq(optional, optional),
			eq(related, related),
			eq(name, related),
			eq(double(name), double(name)),
			...textChecks(name, term(literal("A"))),
			...textChecks(name, related),
			match(name, optional, "starts-with"),
		]) {
			expect(searchResultAlwaysReadsAnswer(ifExpr(test, answer, two))).toBe(
				false,
			);
			expect(searchResultAlwaysReadsAnswer(ifExpr(test, two, answer))).toBe(
				false,
			);
		}
	});

	it("does not rely on a calculation of literals to make a Search answer optional", () => {
		// The gate does not compute transcendental functions. Either side
		// of this test still depends only on the saved formula.
		const sine = (value: Expression): Expression => ({
			kind: "call",
			fn: "sin",
			args: [value],
		});
		const zero = term(literal(0));
		const test = eq(sine(zero), zero);
		for (const expression of [
			ifExpr(test, answer, two),
			ifExpr(test, two, answer),
			switchExpr(sine(zero), [switchCase(literal(0), answer)], two),
			ifExpr(and(test, submitted), two, zero),
			ifExpr(or(test, submitted), two, zero),
			ifExpr(
				eq(
					ifExpr(
						selected,
						sine(zero),
						count({ kind: "cases", source: "search-results", where: [] }),
					),
					zero,
				),
				answer,
				two,
			),
		]) {
			expect(searchResultAlwaysReadsAnswer(expression)).toBe(false);
			expect(platforms(expression, "inline")).toEqual(["web-apps"]);
		}
		const countRows = count({
			kind: "cases",
			source: "search-results",
			where: [],
		});
		for (const expression of [
			ifExpr(test, two, zero),
			ifExpr(selected, two, ifExpr(test, answer, zero)),
			ifExpr(eq(sine(countRows), zero), answer, two),
			ifExpr(row, two, ifExpr(test, answer, zero)),
		])
			expect(platforms(expression, "inline")).toEqual(["web-apps", "android"]);
	});

	it("keeps a separate Search on Web Apps when a local opening can read its results or answers", () => {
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
