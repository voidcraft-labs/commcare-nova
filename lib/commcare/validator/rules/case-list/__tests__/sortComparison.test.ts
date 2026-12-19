import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import { calculatedSortMutations } from "@/lib/doc/calculatedSortMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { appliedBatch } from "@/lib/doc/mutations";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { Mutation } from "@/lib/doc/types";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import {
	type BlueprintDoc,
	type CalculatedSort,
	type CaseProperty,
	type Column,
	calculatedColumn,
	plainColumn,
} from "@/lib/domain";
import {
	arith,
	between,
	coalesce,
	concat,
	dateCoerce,
	double,
	type Expression,
	eq,
	ifExpr,
	isBlank,
	isIn,
	literal,
	matchNone,
	neq,
	now,
	prop,
	qualifiedLiteral,
	switchCase,
	switchExpr,
	term,
	today,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { runHistoryStep } from "@/lib/routing/historyStep";
import { findings } from "./caseListRuleFixture";

/* A rule's comparison is the author's choice. An edit elsewhere that makes the
 * field's own comparison agree with it, or gives the field a format that
 * orders by its own labels, leaves a document every runtime orders as before,
 * so the gate admits that edit. Distance over a value that holds no location
 * fails on the device, so the gate refuses it wherever it comes from. */

const score = (data_type?: CaseProperty["data_type"]): CaseProperty => ({
	name: "score",
	label: proseText("Score"),
	...(data_type !== undefined && { data_type }),
});

function listDoc(args: {
	property: CaseProperty;
	columns: Column[];
	calculatedSorts?: CalculatedSort[];
}): BlueprintDoc {
	return buildDoc({
		appName: "Comparison",
		caseTypes: [{ name: "patient", properties: [args.property] }],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					columns: [
						...args.columns,
						plainColumn(testUuid("name"), "case_name", "Name"),
					],
					searchInputs: [],
					...(args.calculatedSorts && {
						calculatedSorts: args.calculatedSorts,
					}),
				},
				forms: [
					{
						name: "Register",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "case_name",
								label: "Name",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
						],
					},
				],
			},
		],
	});
}

const retype = (doc: BlueprintDoc, property: CaseProperty) =>
	mutationCommitVerdict(
		doc,
		[{ kind: "setCaseProperty", caseType: "patient", property }],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);

/** The edit commits, and the whole validator finds nothing in what it left:
 *  an edit the scoped gate let through over a finding would fail the export. */
function expectAdmitted(verdict: ReturnType<typeof retype>) {
	expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	expect(findings(verdict.nextDoc)).toEqual([]);
}

describe("a rule's comparison", () => {
	it("admits a property edit that makes the field's own comparison the chosen one", () => {
		const doc = listDoc({
			property: score("text"),
			columns: [
				plainColumn(testUuid("score"), "score", "Score", {
					sort: { direction: "asc", priority: 0, comparator: "integer" },
				}),
			],
		});
		expect(findings(doc)).toEqual([]);
		const verdict = retype(doc, score("int"));
		expectAdmitted(verdict);
	});

	it("admits options that give the field an order of its own labels", () => {
		const doc = listDoc({
			property: score("text"),
			columns: [
				plainColumn(testUuid("score"), "score", "Score", {
					sort: { direction: "asc", priority: 0, comparator: "decimal" },
				}),
			],
		});
		const verdict = retype(doc, {
			...score("single_select"),
			options: [
				{ value: "low", label: proseText("Low") },
				{ value: "high", label: proseText("High") },
			],
		});
		expectAdmitted(verdict);
	});

	it("admits a property edit that makes a calculation's own comparison the chosen one", () => {
		const doc = listDoc({
			property: score("text"),
			columns: [],
			calculatedSorts: [
				{
					uuid: testUuid("score-sort"),
					expression: term(prop("patient", "score")),
					direction: "asc",
					priority: 0,
					comparator: "integer",
				},
			],
		});
		expect(findings(doc)).toEqual([]);
		const verdict = retype(doc, score("int"));
		expectAdmitted(verdict);
	});
});

describe("blank values in an order calculation", () => {
	const rule: CalculatedSort = {
		uuid: testUuid("score-sort"),
		expression: term(prop("patient", "score")),
		direction: "asc",
		priority: 0,
	};
	const descending: CalculatedSort = { ...rule, direction: "desc" };
	const last: CalculatedSort = { ...rule, blanks: "last" };

	function fixture() {
		const doc = listDoc({
			property: score("text"),
			columns: [],
			calculatedSorts: [rule],
		});
		assertAdmittedDoc(doc);
		const moduleUuid = doc.moduleOrder[0];
		const edit = (from: CalculatedSort, to: CalculatedSort) =>
			calculatedSortMutations(moduleUuid, [from], [to]);
		const update = (
			patch: Extract<Mutation, { kind: "updateCalculatedSort" }>["patch"],
		): Mutation => ({
			kind: "updateCalculatedSort",
			moduleUuid,
			uuid: rule.uuid,
			patch,
		});
		return { doc, moduleUuid, edit, update };
	}

	function commit(doc: BlueprintDoc, batch: Mutation[]) {
		const verdict = mutationCommitVerdict(
			doc,
			batch,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		return verdict;
	}

	it("refuses a redundant blank placement in one patch or in either order of concurrent edits", () => {
		const { doc, moduleUuid, edit, update } = fixture();
		const turn = edit(rule, descending);
		const place = edit(rule, last);
		const turned = commit(doc, turn).nextDoc;
		const placed = commit(doc, place).nextDoc;
		for (const [base, batch] of [
			[doc, [update({ direction: "desc", blanks: "last" })]],
			[turned, place],
			[placed, turn],
		] as const) {
			const verdict = mutationCommitVerdict(
				base,
				batch,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (verdict.ok) throw new Error("Accepted descending with blanks last");
			expect(verdict.findings).toMatchObject([
				{
					code: "CASE_LIST_CALCULATED_SORT_TYPE_ERROR",
					location: { moduleUuid },
					details: { sortUuid: rule.uuid, shape: "default-blanks" },
				},
			]);
			expect(userFacingError(verdict.findings[0])).toContain("blank values");
		}
		// A fresh direction change also clears the old override.
		const fresh = commit(placed, edit(last, descending));
		expect(fresh.nextDoc).toEqual(turned);
	});

	it("keeps a blank placement that becomes an override later in the batch and on replay", () => {
		const { doc, moduleUuid, update } = fixture();
		const saved = commit(doc, [
			update({ blanks: "first" }),
			update({ direction: "desc" }),
		]);
		const config = saved.nextDoc.modules[moduleUuid].caseListConfig;
		expect(config?.calculatedSorts).toEqual([
			{ ...descending, blanks: "first" },
		]);
		assertAdmittedDoc(saved.nextDoc);
		const wire = JSON.parse(JSON.stringify(saved.mutations));
		const replayed = appliedBatch(doc, admitMutationBatch(wire));
		expect(replayed.doc).toEqual(saved.nextDoc);
	});

	it("refuses undo when a peer's blank placement would become the default", () => {
		const { doc, edit } = fixture();
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		store.getState().startTracking();
		const mine = commit(doc, edit(rule, descending));
		store.getState().commitDoc(mine.nextDoc, mine.mutations);
		store.getState().takeCommandBatches();
		const peer = commit(
			mine.nextDoc,
			edit(descending, { ...descending, blanks: "first" }),
		);
		store.getState().beginRemoteApply();
		try {
			store.getState().applyMany(peer.mutations);
		} finally {
			store.getState().endRemoteApply();
		}
		const before = store.getState();
		expect(before.doc).toEqual(peer.nextDoc);
		expect(
			runHistoryStep(before, "undo", {
				canEdit: true,
				lookupCommitState: {
					kind: "ready",
					lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
				},
			}),
		).toMatchObject({
			kind: "refused",
			message: expect.stringMatching(
				/blank values first.*choose the direction again/,
			),
		});
		expect(store.getState()).toBe(before);
		expect(store.getState().takeCommandBatches()).toEqual([]);
	});
});

describe("distance", () => {
	const guard = eq(prop("patient", "case_name"), literal("Ada"));
	const point = term(prop("patient", "score"));
	const ordered = (
		expression: Expression,
		comparator: "distance" | "integer" = "distance",
	) =>
		listDoc({
			property: score("geopoint"),
			columns: [
				calculatedColumn(testUuid("where"), "Where", expression, {
					sort: { direction: "asc", priority: 0, comparator },
				}),
			],
		});
	const distance = (fallback: Expression, selected: Expression = point) =>
		ordered(ifExpr(guard, selected, fallback));

	it("checks fixed distance text even when every remaining result has the same type", () => {
		const ada = term(literal("Ada"));
		const pending = term(literal("pending"));
		const coordinates = switchCase(literal("Bea"), term(literal("1 2")));
		const located = switchCase(literal("Ada"), point);
		const original = switchExpr(ada, [located, coordinates], pending);
		const removed = switchExpr(ada, [coordinates], pending);
		for (const valid of [
			original,
			switchExpr(term(literal("Bea")), [coordinates], pending),
			ifExpr(guard, term(prop("patient", "case_name")), term(literal(""))),
		])
			expect(findings(ordered(valid)), JSON.stringify(valid)).toEqual([]);
		for (const invalid of [
			pending,
			removed,
			concat(pending, term(literal(" 2"))),
		])
			expect(findings(ordered(invalid)), JSON.stringify(invalid)).toMatchObject(
				[
					{
						code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
						details: { valueType: "invalid-coordinates" },
					},
				],
			);
		expect(findings(ordered(removed, "integer"))).toEqual([]);
	});

	it("checks each calculated result while letting a guard choose between location values", () => {
		for (const valid of ["", "1 2", "1.0  -2 3 4 ", "0x1p2 9e3"])
			expect(findings(distance(term(literal(valid))))).toEqual([]);
		expect(findings(distance(guard, term(literal(2))))).toMatchObject([
			{
				code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
				details: {
					columnUuid: testUuid("where"),
					shape: "not-a-location",
					valueType: "int",
				},
			},
		]);
	});

	it("reads fixed distance text with Core's number and blank spellings and leaves case values open", () => {
		for (const valid of [
			concat(term(literal(1)), term(literal(" ")), term(literal(-2.5))),
			// Core writes a number within 1e-12 of zero as "0".
			concat(term(literal(1e-13)), term(literal(".5 2"))),
			concat(term(literal(null)), term(qualifiedLiteral("1 2", "text"))),
			coalesce(
				ifExpr(
					guard,
					concat(term(literal(1)), term(literal(" 2"))),
					term(literal("3 4")),
				),
				term(literal("never a location")),
			),
			concat(term(prop("patient", "case_name")), term(literal(" 2"))),
			ifExpr(matchNone(), concat(term(literal(1)), term(literal(2))), point),
		])
			expect(findings(distance(valid)), JSON.stringify(valid)).toEqual([]);
	});

	function expectInvalidCoordinates(value: Expression) {
		expect(findings(distance(value)), JSON.stringify(value)).toMatchObject([
			{
				code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
				details: {
					columnUuid: testUuid("where"),
					valueType: "invalid-coordinates",
				},
			},
		]);
	}

	it("checks fixed string calls in distance formulas", () => {
		const call = (
			fn: Extract<Expression, { kind: "call" }>["fn"],
			...args: (string | number | Expression)[]
		): Expression => ({
			kind: "call",
			fn,
			args: args.map((arg) =>
				typeof arg === "object" ? arg : term(literal(arg)),
			),
		});
		const pending = call("substr", "pending", 0, 2);
		const coordinates = call("substr", "1 2 text", 0, 3);
		for (const valid of [
			coordinates,
			call("substr", "😀1 2", 2),
			call("substr", "prefix1 2", -3),
			call("substr", "pending", 0, 8), // past the end gives a blank
			call("substring-after", "1 2", "|"),
			call("substring-before", "1 2|pending", "|"),
			call("translate", "1x 2", "xx", "z"), // deletion wins
			call("join", " ", 1, 2),
			call("join-chunked", " ", 1, "12"),
			call("sort", "2 1"),
			call("sort-by", "2 1", "a b"),
			concat(call("selected-at", "a 1", 1), term(literal(" 2"))),
			call("substr", term(prop("patient", "case_name")), 0, 3),
			ifExpr(matchNone(), pending, point),
			coalesce(coordinates, pending),
		])
			expect(findings(distance(valid)), JSON.stringify(valid)).toEqual([]);
		for (const invalid of [
			pending,
			call("substr", "1 2", 0, 1.9),
			call("substring-after", "pending", "|"),
			call("substring-before", "pending|1 2", "|"),
			call("translate", "1x2", "x", ""),
			call("join", "x", 1, 2),
			call("join-chunked", "", 1, "12"),
			call("sort", "pending 1"),
			call("sort-by", "pending 1", "a b"),
			call("selected-at", "pending 1", 0),
			concat(call("count-selected", "one two"), term(literal("3"))),
			coalesce(call("substr", "pending", 0, 8), pending),
		])
			expectInvalidCoordinates(invalid);
	});

	it("checks only the distance text selected by folded column guards", () => {
		const one = term(literal(1));
		const two = term(literal(2));
		const guards: [Expression, boolean][] = [
			[between(two, { lower: one, upper: literal(3) }), true],
			[between(two, { lower: one, upper: two, upperInclusive: false }), false],
			[isIn(two, literal(1), literal(2)), true],
			[isIn(two, literal(1), literal(3)), false],
			[{ ...isBlank(literal("")), spelling: "string-equals-empty" }, true],
			[isBlank(literal(" ")), false],
		];
		for (const [condition, chosen] of guards) {
			const choose = (reached: Expression, skipped: Expression) =>
				chosen
					? ifExpr(condition, reached, skipped)
					: ifExpr(condition, skipped, reached);
			const valid = choose(point, term(literal("12")));
			expect(findings(distance(valid)), JSON.stringify(condition)).toEqual([]);
			const invalid = concat(
				one,
				choose(term(literal("2")), term(literal(" 2"))),
			);
			expectInvalidCoordinates(invalid);
		}
	});

	it("skips numeric NaN only before the final distance fallback", () => {
		const missing: Expression = {
			kind: "call",
			fn: "number",
			args: [term(literal("1e2"))],
		};
		const blank = term(literal(""));
		const location = term(literal("1 2"));
		for (const valid of [
			coalesce(missing, location),
			coalesce(ifExpr(guard, missing, point), location),
			coalesce(coalesce(blank, missing), location),
		])
			expect(findings(distance(valid))).toEqual([]);
		expectInvalidCoordinates(coalesce(term(literal("NaN")), location));
		expectInvalidCoordinates(coalesce(missing, term(literal("north"))));
		expect(findings(distance(coalesce(blank, missing)))).toMatchObject([
			{ code: "CASE_LIST_DISTANCE_NEEDS_LOCATION" },
		]);
	});

	it("checks fixed numeric conversions and arithmetic in distance text", () => {
		const one = term(literal(1));
		const two = term(literal(2));
		const numeric = (value: Expression): Expression => ({
			kind: "call",
			fn: "number",
			args: [value],
		});
		const joined = concat(one, numeric(two));
		const sum = arith("+", two, term(literal(0)));
		const suffix = term(literal(".5 2"));
		const negative = term(literal(-5));
		const fraction = arith("div", negative, two);
		for (const valid of [
			concat(one, term(literal(" ")), numeric(two)),
			concat(arith("quotient", negative, two), suffix),
			concat({ kind: "call", fn: "int", args: [fraction] }, suffix),
			concat(numeric(term(prop("patient", "case_name"))), suffix),
			concat(numeric(term(literal("1970-01-01"))), suffix),
			ifExpr(matchNone(), joined, point),
			coalesce(concat(numeric(one), term(literal(" 2"))), joined),
		])
			expect(findings(distance(valid)), JSON.stringify(valid)).toEqual([]);

		for (const invalid of [
			joined,
			concat(one, numeric(term(literal("1-2")))),
			concat(one, numeric(term(literal("2026-02-29")))),
			concat(one, sum),
			concat(one, double(term(qualifiedLiteral("2", "text")))),
			// Real division produces "-2.5.5 2". Whole division gives "-2.5 2".
			concat(fraction, suffix),
			// A tiny operand would round to "0" if formatted before multiplication.
			concat(arith("*", term(literal(1e-13)), term(literal(5e12))), suffix),
			// Core reads exponent text as NaN, so this produces "1NaN 3".
			concat(one, numeric(term(literal("1e2"))), term(literal(" 3"))),
		])
			expectInvalidCoordinates(invalid);
		expect(findings(distance(sum))).toMatchObject([
			{
				code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
				details: { valueType: "int" },
			},
		]);
	});

	it("checks fixed branches nested inside distance text", () => {
		const one = term(literal("1"));
		const two = term(literal("2"));
		const separated = term(literal(" 2"));
		const number: Expression = { kind: "call", fn: "number", args: [one] };
		const selected = eq(number, literal(1));
		const choose = (yes: Expression, no: Expression) =>
			switchExpr(number, [switchCase(literal(1), yes)], no);
		const local = term(prop("patient", "case_name"));
		for (const part of [
			coalesce(term(literal("")), two),
			ifExpr(selected, two, separated),
			choose(two, separated),
		])
			expectInvalidCoordinates(concat(one, part));

		for (const valid of [
			concat(one, coalesce(separated, two)),
			concat(one, ifExpr(selected, separated, two)),
			concat(one, choose(separated, two)),
			concat(one, coalesce(local, separated)),
			concat(one, ifExpr(guard, local, separated)),
			ifExpr(selected, point, concat(one, two)),
		])
			expect(findings(distance(valid)), JSON.stringify(valid)).toEqual([]);
	});

	it("checks complete printed coordinates across choices without expanding their combinations", () => {
		const text = (value: string) => term(literal(value));
		const asText = (value: Expression): Expression => ({
			kind: "call",
			fn: "string",
			args: [value],
		});
		const seven = term(literal(7));
		const zero = term(literal(0));
		const choice = ifExpr(guard, text("1 2"), seven);
		const name = term(prop("patient", "case_name"));
		const tail = switchExpr(
			name,
			[switchCase(literal("Bea"), text(" 2"))],
			seven,
		);
		const empty = text("");
		const suffix = text(" 2");
		for (const invalid of [
			asText(choice),
			concat(empty, choice),
			concat(text("1"), asText(tail)),
			asText(ifExpr(guard, point, seven)),
			concat(text("1 "), ifExpr(guard, text("2 3 4 5"), seven)),
			coalesce(asText(ifExpr(guard, text("1 2"), empty)), text("pending")),
		])
			expect(findings(ordered(invalid)), JSON.stringify(invalid)).toMatchObject(
				[
					{
						code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
						details: { valueType: "invalid-coordinates" },
					},
				],
			);
		expect(findings(ordered(asText(choice), "integer"))).toEqual([]);

		const digit = ifExpr(guard, text("1"), seven);
		const missing = arith("div", zero, zero);
		const substring: Expression = {
			kind: "call",
			fn: "substr",
			args: [text("3 5"), zero, term(literal(3))],
		};
		for (const valid of [
			concat(digit, suffix),
			concat(text("1 "), asText(ifExpr(guard, text("-2"), seven))),
			concat(digit, text("e-"), digit, suffix),
			concat(text("0"), text("x"), digit, text("p+"), digit, suffix),
			concat(text("+Inf"), text("inity -"), text("NaN")),
			concat(coalesce(missing, text("2")), substring),
			concat(
				text("1 "),
				coalesce(asText(ifExpr(guard, empty, seven)), text("2")),
			),
			coalesce(concat(digit, suffix), text("unreachable")),
			asText(ifExpr(matchNone(), seven, text("1 2"))),
			// Each chosen digit leaves the same number prefix for the next.
			concat(digit, ...Array.from({ length: 32 }, () => digit), suffix),
		])
			expect(findings(ordered(valid)), JSON.stringify(valid)).toEqual([]);
	});

	it("keeps joined coordinates on the same row when parts share a condition", () => {
		const text = (value: string) => term(literal(value));
		const name = term(prop("patient", "case_name"));
		const same = eq(name, literal("Ada"));
		const first = ifExpr(guard, text("1 "), text(""));
		const second = ifExpr(same, text("2"), text("3 4"));
		for (const valid of [
			concat(first, second),
			concat(first, ifExpr(same, term(literal(2)), text("3 4"))),
			// Both Ada and Bea have two components. Other names have three.
			concat(
				ifExpr(guard, text(""), text("1 ")),
				ifExpr(eq(name, literal("Bea")), text(""), text("2 ")),
				text("3"),
			),
		])
			expect(findings(ordered(valid)), JSON.stringify(valid)).toEqual([]);
		const clock = eq(now(), now());
		for (const invalid of [
			concat(first, ifExpr(same, text("2"), term(literal(7)))),
			// Re-reading a clock can change the condition between parts.
			concat(
				ifExpr(clock, text("1 "), text("")),
				ifExpr(clock, text("2"), text("3 4")),
			),
		])
			expect(findings(ordered(invalid))).toMatchObject([
				{
					code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
					details: { valueType: "invalid-coordinates" },
				},
			]);
	});

	it("checks reachable column spellings across several guards", () => {
		const text = (value: string) => term(literal(value));
		const name = term(prop("patient", "case_name"));
		const bea = eq(name, literal("Bea"));
		const open = neq(name, literal("Closed"));
		const first = ifExpr(guard, text("1 "), text(""));
		const second = ifExpr(guard, term(literal(2)), text("3 4"));
		for (const valid of [
			// A case cannot match both names, so the single "3" is unreachable.
			concat(
				ifExpr(guard, text(""), text("1 ")),
				ifExpr(bea, term(literal(3)), text("2 3")),
			),
			concat(first, coalesce(second, text(""))),
			concat(
				first,
				switchExpr(
					name,
					[switchCase(literal("Ada"), term(literal(2)))],
					text("3 4"),
				),
			),
			concat(
				ifExpr(guard, text("1 "), term(literal(5))),
				ifExpr(guard, text("3"), text(" 7")),
				ifExpr(bea, text("1"), text("2")),
			),
			concat(
				ifExpr(open, first, text("1 ")),
				ifExpr(open, ifExpr(guard, text("2"), text("3 4")), text("2")),
			),
		])
			expect(findings(ordered(valid)), JSON.stringify(valid)).toEqual([]);

		for (const invalid of [
			// The other condition cannot repair the bad branch, in either order.
			concat(
				ifExpr(guard, text("1 2"), text("pending")),
				ifExpr(bea, text(" 3"), text(" 4")),
			),
			concat(
				ifExpr(bea, text("1 "), text("2 ")),
				ifExpr(guard, text("3"), text("pending")),
			),
			// A switch with several arms still contributes a single printed part.
			concat(
				text(""),
				switchExpr(
					name,
					[
						switchCase(literal("Ada"), text("1 2")),
						switchCase(literal("Bea"), term(literal(3))),
					],
					text("2 3"),
				),
			),
		])
			expect(findings(ordered(invalid)), JSON.stringify(invalid)).toMatchObject(
				[
					{
						code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
						details: { valueType: "invalid-coordinates" },
					},
				],
			);
	});

	it("keeps equality of clock spellings separate from equality of instants", () => {
		const moment = eq(
			prop("patient", "score"),
			qualifiedLiteral("2026-01-01T01:00:00+01:00", "datetime"),
		);
		const spelling = { ...moment, heldCoreComparison: true } as const;
		const point = term(literal("1 2"));
		const document = (inside: Expression) =>
			listDoc({
				property: score("datetime"),
				columns: [
					calculatedColumn(
						testUuid("where"),
						"Where",
						ifExpr(
							moment,
							ifExpr(inside, point, term(literal("pending"))),
							point,
						),
						{ sort: { direction: "asc", priority: 0, comparator: "distance" } },
					),
				],
			});
		// A case can hold 2026-01-01T00:00:00.000Z. Only the outer
		// comparison then succeeds, so the worker would sort "pending".
		expect(findings(document(spelling))).toMatchObject([
			{
				code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
				details: { valueType: "invalid-coordinates" },
			},
		]);
		expect(findings(document({ ...moment }))).toEqual([]);
	});

	it("keeps matching case tests aligned across switches and printed choices", () => {
		const text = (value: string) => term(literal(value));
		const asText = (value: Expression): Expression => ({
			kind: "call",
			fn: "string",
			args: [value],
		});
		const whenAda = (yes: Expression, no: Expression) =>
			switchExpr(
				term(prop("patient", "case_name")),
				[switchCase(literal("Ada"), yes)],
				no,
			);
		const first = text("1 ");
		const empty = text("");
		const pair = text("1 2");
		const three = term(literal(3));
		const pending = text("pending");
		for (const invalid of [
			concat(ifExpr(guard, first, empty), whenAda(pair, three)),
			concat(whenAda(first, empty), ifExpr(guard, pair, three)),
			concat(whenAda(first, empty), whenAda(pair, three)),
		])
			expect(findings(ordered(invalid)), JSON.stringify(invalid)).toMatchObject(
				[
					{
						code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
						details: { valueType: "invalid-coordinates" },
					},
				],
			);
		for (const valid of [
			concat(whenAda(first, empty), whenAda(three, pair)),
			ifExpr(
				guard,
				asText(whenAda(pair, pending)),
				asText(whenAda(pending, pair)),
			),
			whenAda(
				asText(ifExpr(guard, pair, pending)),
				asText(ifExpr(guard, pending, pair)),
			),
			whenAda(asText(whenAda(pair, pending)), asText(whenAda(pending, pair))),
		])
			expect(findings(ordered(valid)), JSON.stringify(valid)).toEqual([]);
	});

	it("requires a possible coordinate for each printed branch", () => {
		const text = (value: string) => term(literal(value));
		const name = term(prop("patient", "case_name"));
		const bea = eq(name, literal("Bea"));
		const pair = text("1 2");
		const pending = text("pending");
		const three = term(literal(3));
		const tail = ifExpr(guard, text(" 3"), text(" 4"));
		const choose = (middle: Expression, fallback: Expression) =>
			switchExpr(
				name,
				[switchCase(literal("Ada"), pair), switchCase(literal("Bea"), middle)],
				fallback,
			);
		for (const invalid of [
			concat(choose(pending, three), tail),
			concat(choose(three, pending), tail),
			concat(ifExpr(guard, pair, ifExpr(bea, pending, three)), tail),
			concat(choose(three, pair), ifExpr(guard, text(" "), text("  "))),
			concat(ifExpr(guard, text("1 "), text("2 ")), choose(text(""), pair)),
			// The 3 gets a partner only if the same test gives different
			// answers. A non-Ada row prints just 3.
			concat(ifExpr(guard, text("1 "), text("")), ifExpr(guard, pair, three)),
		])
			expect(findings(ordered(invalid)), JSON.stringify(invalid)).toMatchObject(
				[
					{
						code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
						details: { valueType: "invalid-coordinates" },
					},
				],
			);

		const asText = (value: Expression): Expression => ({
			kind: "call",
			fn: "string",
			args: [value],
		});
		const nested = ifExpr(eq(name, literal("Ada")), pair, pending);
		for (const valid of [
			concat(choose(three, pair), tail),
			concat(coalesce(asText(choose(text(""), pair)), three), tail),
			concat(
				text(""),
				coalesce(
					concat(
						ifExpr(guard, pair, text("")),
						ifExpr(guard, text(""), text("3 4")),
					),
					pending,
				),
			),
			asText(ifExpr(guard, nested, ifExpr(bea, text("3 4"), text("5 6")))),
			ifExpr(guard, asText(nested), text("3 4")),
			ifExpr(guard, pair, asText(ifExpr(guard, pending, text("3 4")))),
		])
			expect(findings(ordered(valid)), JSON.stringify(valid)).toEqual([]);
	});

	it("checks printed native dates and instants in distance choices", () => {
		const name = term(prop("patient", "case_name"));
		for (const clock of [today(), now()]) {
			const choice = ifExpr(guard, term(literal("1 2")), clock);
			for (const invalid of [
				{ kind: "call", fn: "string", args: [choice] },
				concat(name, choice),
			] satisfies Expression[])
				expect(findings(ordered(invalid))).toMatchObject([
					{
						code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
						details: { valueType: "invalid-coordinates" },
					},
				]);
		}
	});

	it("preserves blank and NaN date conversions inside printed coordinates", () => {
		const text = (value: string) => term(literal(value));
		const zero = term(literal(0));
		const two = term(literal(2));
		const blank = dateCoerce(text(""));
		const missing = dateCoerce(arith("div", zero, zero));
		for (const valid of [
			concat(text("1 2"), blank),
			concat(text("1 "), coalesce(missing, two)),
			concat(text("1 "), missing),
			concat(text("1 2"), dateCoerce(term(prop("patient", "case_name")))),
		])
			expect(findings(ordered(valid)), JSON.stringify(valid)).toEqual([]);
		for (const invalid of [
			concat(text("1 "), blank),
			concat(text("1 2"), missing),
			concat(text("1 "), dateCoerce(two)),
			concat(text("1 "), dateCoerce(today())),
		])
			expect(findings(ordered(invalid)), JSON.stringify(invalid)).toMatchObject(
				[
					{
						code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
						details: { valueType: "invalid-coordinates" },
					},
				],
			);
	});

	it("keeps component counts around printed numbers", () => {
		const text = (value: string) => term(literal(value));
		const number: Expression = {
			kind: "call",
			fn: "number",
			args: [term(prop("patient", "case_name"))],
		};
		for (const invalid of [
			concat(ifExpr(guard, text("1 2"), number), text(" ")),
			concat(text("1 2 3 4 "), ifExpr(guard, text(" "), number)),
		])
			expect(findings(ordered(invalid)), JSON.stringify(invalid)).toMatchObject(
				[
					{
						code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
						details: { valueType: "invalid-coordinates" },
					},
				],
			);
		for (const valid of [
			concat(text("1 "), number, text("  ")),
			concat(text("1 2 3 "), number, text(" ")),
			concat(text("1 "), number, text(".5 3")),
			concat(text("1 "), number, text("x1p0")),
		])
			expect(findings(ordered(valid)), JSON.stringify(valid)).toEqual([]);
	});

	it("checks printed Boolean and number spellings around case values", () => {
		const name = term(prop("patient", "case_name"));
		const boolean = eq(name, literal("Bea"));
		const number: Expression = { kind: "call", fn: "number", args: [name] };
		const coordinates = term(literal("1 2"));
		const empty = term(literal(""));
		for (const other of [boolean, number]) {
			const choice = ifExpr(guard, coordinates, other);
			for (const expression of [
				{ kind: "call", fn: "string", args: [choice] },
				concat(empty, choice),
			] satisfies Expression[])
				expect(findings(ordered(expression))).toMatchObject([
					{
						code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
						details: { valueType: "invalid-coordinates" },
					},
				]);
		}
		expect(
			findings(
				ordered(concat(term(literal("pending ")), ifExpr(guard, point, name))),
			),
		).toMatchObject([
			{
				code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
				details: { valueType: "invalid-coordinates" },
			},
		]);
		for (const valid of [
			concat(number, term(literal(" 2"))),
			concat(term(literal("1 ")), number),
			concat(term(literal("1 ")), ifExpr(guard, name, number)),
		])
			expect(findings(ordered(valid)), JSON.stringify(valid)).toEqual([]);
	});

	it("refuses invalid fixed distance text even inside a nested concatenation", () => {
		for (const invalid of [
			...["Pending", "1,2", "1 2 3 4 5", "1 pending", true].map((value) =>
				term(literal(value)),
			),
			concat(term(literal(1)), term(literal(2))),
			coalesce(
				ifExpr(
					guard,
					concat(term(literal(1)), term(literal(" 2"))),
					term(literal("")),
				),
				term(literal("missing location")),
			),
			concat(term(literal("1 ")), concat(term(literal(2)), term(literal("x")))),
			concat(term(literal("1 ")), term(qualifiedLiteral("pending", "text"))),
			concat(term(literal("1 ")), term(literal(null))),
			concat(term(literal("1 ")), term(literal(false))),
			concat(term(literal("1 ")), matchNone()),
			concat(term(literal(1)), {
				kind: "call",
				fn: "string",
				args: [{ kind: "negate", value: term(literal(0)) }],
			}),
			// Core produces "2.0E-4e2 3". JavaScript would accept "0.0002e2 3".
			concat(term(literal(0.0002)), term(literal("e2 3"))),
		])
			expectInvalidCoordinates(invalid);
	});

	const distanceOn = (property: CaseProperty) =>
		listDoc({
			property,
			columns: [
				plainColumn(testUuid("score"), "score", "Where", {
					sort: { direction: "asc", priority: 0, comparator: "distance" },
				}),
			],
		});

	it.each([
		["a location", score("geopoint")],
		["text a CommCare HQ app saves a location as", score("text")],
		["a property of no declared type", score()],
	])("orders %s", (_name, property) => {
		expect(findings(distanceOn(property))).toEqual([]);
	});

	it.each([
		["int", "whole numbers"],
		["decimal", "decimal numbers"],
		["date", "dates"],
		["datetime", "dates and times"],
	] as const)("refuses a %s property, naming the column", (type, noun) => {
		const refused = findings(distanceOn(score(type))).filter(
			(finding) => finding.code === "CASE_LIST_DISTANCE_NEEDS_LOCATION",
		);
		expect(refused).toHaveLength(1);
		expect(refused[0].details).toMatchObject({
			columnUuid: testUuid("score"),
			shape: "not-a-location",
			valueType: type,
		});
		expect(userFacingError(refused[0])).toBe(
			`"Where" in "Patients"'s Default order compares by distance, but it holds ${noun} rather than a location. You can choose another comparison, or order by an item that holds a location.`,
		);
	});

	it("refuses a retype that leaves a distance rule without a location", () => {
		const doc = distanceOn(score("geopoint"));
		expect(findings(doc)).toEqual([]);
		const verdict = retype(doc, score("int"));
		expect(verdict.ok).toBe(false);
		expect(
			verdict.ok ? [] : verdict.findings.map((finding) => finding.code),
		).toEqual(["CASE_LIST_DISTANCE_NEEDS_LOCATION"]);
	});
});
