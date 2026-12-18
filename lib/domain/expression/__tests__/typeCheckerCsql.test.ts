// The checker's rules for CommCare search queries and the record slots that
// read a case chosen in an earlier menu.
// Each case types an expression in a real slot of one document and asserts
// the finding the slot's targets and the node's search position decide.

import { freeze } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	chosen,
	chosenCase,
	chosenCaseDoc,
	chosenCaseProperty,
} from "../../__tests__/chosenCaseFixture";
import type { BlueprintDoc } from "../../blueprint";
import { advancedSearchInputDef } from "../../modules";
import { contentRunsOn, platformFeatureUses } from "../../platformUses";
import { proseText } from "../../prose";
import { settledCopyOf } from "../../settled";
import {
	ancestorPath,
	arith,
	between,
	concat,
	count,
	dateCoerce,
	datetimeCoerce,
	double,
	eq,
	exists,
	formatDate,
	gt,
	gte,
	ifExpr,
	input,
	isIn,
	literal,
	match,
	matchAll,
	matchesPattern,
	multiSelectAll,
	multiSelectAny,
	now,
	prop,
	qualifiedLiteral,
	relationStep,
	sessionContext,
	sessionUser,
	switchCase,
	switchExpr,
	term,
	today,
	within,
} from "../builders";
import { slotContext } from "../context";
import { SEARCH_NAME_READ_REFUSAL } from "../searchName";
import { walkSearchRuntimeValues } from "../searchRuntimeValues";
import { checkExpression } from "../typeChecker";
import type { Expression, ExpressionSlotRef } from "../types";

const LOOKUP = testUuid("csql-checker-lookup");

/** The chosen-case document with Search on Members, one advanced field and
 * the properties the rules below read. */
function searchDoc(runsOnlyOn?: "android" | "web-apps"): BlueprintDoc {
	const doc = structuredClone(chosenCaseDoc());
	if (runsOnlyOn) doc.appSettings.runsOnlyOn = runsOnlyOn;
	const member = doc.caseTypes?.find((type) => type.name === "member");
	const household = doc.caseTypes?.find((type) => type.name === "household");
	if (member === undefined || household === undefined)
		throw new Error("The chosen-case fixture lost a case type.");
	member.properties.push(
		{ name: "dob", label: proseText("Born"), data_type: "date" },
		{ name: "seen", label: proseText("Seen"), data_type: "datetime" },
		{ name: "home", label: proseText("Home"), data_type: "geopoint" },
		{
			name: "tags",
			label: proseText("Tags"),
			data_type: "multi_select",
			options: [
				{ value: "a", label: proseText("A") },
				{ value: "b", label: proseText("B") },
			],
		},
	);
	member.properties.push({
		name: "location_id",
		label: proseText("Location ID"),
	});
	household.properties.push({
		name: "location_id",
		label: proseText("Location ID"),
	});
	household.properties.push({
		name: "kind",
		label: proseText("Kind"),
		data_type: "single_select",
		options: [{ value: "farm", label: proseText("Farm") }],
	});
	const members = doc.modules[chosen.members];
	doc.modules[chosen.members] = {
		...members,
		caseSearchConfig: {},
		caseListConfig: {
			...(members.caseListConfig ?? caseListConfig([])),
			searchInputs: [
				advancedSearchInputDef(LOOKUP, "lookup", "Lookup", "text", matchAll()),
			],
		},
	};
	return settledCopyOf(freeze(doc, true));
}

const FILTER = (module: (typeof chosen)[keyof typeof chosen]) =>
	({ entity: "module", uuid: module, slot: "case_list_filter" }) as const;
const PREDICATE: ExpressionSlotRef = {
	entity: "module",
	uuid: chosen.members,
	slot: "search_input_predicate",
	member: { searchInputUuid: LOOKUP },
};
const DISPLAY: ExpressionSlotRef = {
	entity: "form",
	uuid: chosen.memberForm,
	slot: "form_display_condition",
};

function findings(
	slot: ExpressionSlotRef,
	expression: Expression,
	doc: BlueprintDoc = searchDoc(),
) {
	const ctx = slotContext(doc, slot, new Map());
	if (ctx === undefined) throw new Error("The slot has no owner here.");
	return checkExpression(expression, ctx).errors;
}
const codes = (slot: ExpressionSlotRef, expression: Expression) =>
	findings(slot, expression).map((error) => error.code);
/** Each finding's path and message, named beside an assertion on its codes
 *  so a failure says which node was refused and why. */
const said = (slot: ExpressionSlotRef, expression: Expression) =>
	JSON.stringify(
		findings(slot, expression).map(({ path, message }) => ({ path, message })),
	);

const member = (property: string) => term(prop("member", property));
const caseRowType: Expression = {
	kind: "term",
	term: { kind: "case-row-type" },
};
const caseType = (name: string): Expression => ({
	kind: "term",
	term: { kind: "case-type", caseType: name },
});
const lookup = term(input(LOOKUP));

it.each([
	"search_input_required_when",
	"search_input_validation_rule",
] as const)("checks contains on a Search answer in %s", (slot) => {
	const ref: ExpressionSlotRef = {
		entity: "module",
		uuid: chosen.members,
		slot,
		member: { searchInputUuid: LOOKUP },
	};
	const contains = (text: Expression): Expression => ({
		kind: "call",
		fn: "contains",
		args: [lookup, text],
	});
	expect(findings(ref, contains(term(literal("north"))))).toEqual([]);
	expect(findings(ref, contains(member("village_name")))).toMatchObject([
		{ code: "case-data-unavailable", path: ["call", "args", 1] },
	]);
});

describe("a pattern the worker tests before Search", () => {
	const search: ExpressionSlotRef = {
		entity: "module",
		uuid: chosen.members,
		slot: "case_search_filter",
	};
	const username = sessionContext("username");
	const village = member("village_name");
	const north = term(literal("north"));
	const south = term(literal("south"));
	const choose = (test: Expression) =>
		ifExpr(test, eq(village, north), eq(village, south));

	it("can choose clauses, stand alone or choose a value in either Search condition", () => {
		const pattern = matchesPattern(username, "^a");
		for (const slot of [search, PREDICATE]) {
			for (const rule of [
				choose(pattern),
				matchesPattern(lookup, concat(term(literal("^")), term(username))),
				eq(village, ifExpr(pattern, north, south)),
			])
				expect(codes(slot, rule), said(slot, rule)).toEqual([]);
		}
		expect(codes(FILTER(chosen.members), choose(pattern))).toContain(
			"pattern-match-unavailable",
		);
	});

	it("checks a pattern on the first restored case against each worker's alphabet", () => {
		const first = (name: string): Expression => ({
			kind: "project",
			of: { kind: "cases", source: "casedb", first: true, where: [] },
			value: { kind: "restored-property", name },
		});
		const among = (name: string) =>
			ifExpr(
				gt(
					count({
						kind: "cases",
						source: "casedb",
						where: [eq({ kind: "restored-property", name }, north)],
					}),
					literal(0),
				),
				north,
				south,
			);
		const web = searchDoc("web-apps");
		expect(
			codes(PREDICATE, choose(matchesPattern(first("village"), "^N"))),
		).toEqual(["arm-unavailable"]);
		for (const [slot, restored] of [
			[search, first],
			[PREDICATE, among],
		] as const) {
			const both = choose(matchesPattern(restored("village"), "^N"));
			expect(codes(slot, both), said(slot, both)).toEqual([]);
			const lost = choose(matchesPattern(restored("__proto__"), "^N"));
			expect(codes(slot, lost), said(slot, lost)).toEqual([
				"operation-context-value",
			]);
			for (const rule of [
				choose(matchesPattern(restored("Აprobe"), "^N")),
				choose(matchesPattern(username, restored("Აprobe"))),
				eq(
					village,
					ifExpr(matchesPattern(username, "^a"), restored("Აprobe"), north),
				),
			]) {
				expect(findings(slot, rule)).toMatchObject([
					{
						reason: "platform-unavailable",
						platform: {
							feature: "web-case-property-read",
							platform: "android",
						},
					},
				]);
				expect(findings(slot, rule, web)).toEqual([]);
			}
		}
	});

	it("cannot read a candidate case as the subject or the pattern", () => {
		for (const slot of [search, PREDICATE]) {
			for (const test of [
				matchesPattern(village, "^a"),
				matchesPattern(username, village),
			]) {
				expect(findings(slot, choose(test))).toContainEqual(
					expect.objectContaining({
						code: "pattern-match-unavailable",
						path: ["if", "cond"],
					}),
				);
				expect(codes(slot, eq(village, ifExpr(test, north, south)))).toContain(
					"pattern-match-unavailable",
				);
			}
		}
	});
});

describe("property names read by Search", () => {
	const name = "Აprobe";
	const searchFilter = {
		entity: "module",
		uuid: chosen.members,
		slot: "case_search_filter",
	} as const;
	const validation = {
		entity: "module",
		uuid: chosen.members,
		slot: "search_input_validation_rule",
		member: { searchInputUuid: LOOKUP },
	} as const;

	const byId = (key: string): Expression => ({
		kind: "project",
		of: {
			kind: "cases",
			source: "casedb",
			where: [eq({ kind: "prop", property: "case_id" }, literal("home-1"))],
		},
		value: { kind: "restored-property", name: key },
	});
	const byPosition = (key: string): Expression => ({
		kind: "project",
		of: { kind: "cases", source: "casedb", restoredPosition: 2, where: [] },
		value: { kind: "restored-property", name: key },
	});
	const onParent = (key: string) =>
		gt(
			count({
				kind: "filtered-nodes",
				of: byPosition("phone"),
				where: [
					eq(
						{ kind: "restored-property", name: key, parentRow: true },
						literal("North"),
					),
				],
			}),
			literal(0),
		);
	const countMatches = (test: Expression) =>
		eq(
			member("age"),
			count({ kind: "cases", source: "casedb", where: [test] }),
		);

	it.each([
		[
			"a case ID",
			PREDICATE,
			(key: string) => eq(member("village_name"), byId(key)),
		],
		[
			"a position",
			searchFilter,
			(key: string) => eq(member("village_name"), byPosition(key)),
		],
		[
			"a row comparison",
			PREDICATE,
			(key: string) =>
				countMatches(
					eq({ kind: "restored-property", name: key }, literal("North")),
				),
		],
		[
			"a row pattern",
			searchFilter,
			(key: string) =>
				countMatches(
					matchesPattern({ kind: "restored-property", name: key }, "^N"),
				),
		],
		["a filtered property's parent", validation, onParent],
	] as const)(
		"checks an untyped device read through %s exactly once",
		(_, slot, condition) => {
			const android = searchDoc("android");
			const web = searchDoc("web-apps");
			expect(findings(slot, condition("__proto__x"), android)).toEqual([]);
			for (const target of [android, web])
				expect(findings(slot, condition("__proto__"), target)).toMatchObject([
					{ code: "operation-context-value" },
				]);
			expect(findings(slot, condition(name), android)).toMatchObject([
				{
					reason: "platform-unavailable",
					platform: { feature: "web-case-property-read", platform: "android" },
				},
			]);
			expect(findings(slot, condition(name), web)).toEqual([]);
		},
	);

	it("reports what HQ interpolates in a requirement before checking the worker's alphabet", () => {
		const required = {
			...validation,
			slot: "search_input_required_when",
		} as const;
		const dotted = eq(byId("Აprobe.part"), literal("North"));
		expect(findings(required, dotted)).toMatchObject([
			{ reason: "search-required-property-period" },
		]);
		expect(findings(required, onParent("Აprobe.part"))).toMatchObject([
			{ reason: "search-required-relative-read" },
		]);
		expect(findings(validation, onParent("district.code"))).toEqual([]);
	});

	function searchWith(slot: ExpressionSlotRef, condition: Expression) {
		return editDoc(searchDoc(), (draft) => {
			for (const type of draft.caseTypes ?? [])
				if (type.name === "member" || type.name === "household")
					type.properties.push({
						name,
						label: proseText("Region"),
						data_type: "text",
					});
			const config = draft.modules[chosen.members].caseListConfig;
			if (!config) throw new Error("The fixture lost its Search fields.");
			if (slot.slot === "case_search_filter")
				config.searchCondition = condition;
			else
				config.searchInputs = [
					advancedSearchInputDef(LOOKUP, "lookup", "Lookup", "text", condition),
				];
		});
	}

	it.each([PREDICATE, searchFilter])(
		"leaves a server property in $slot available on both platforms",
		(slot) => {
			for (const condition of [
				eq(member(name), literal("x")),
				match(prop("member", name), "x", "starts-with"),
			]) {
				const doc = searchWith(slot, condition);
				expect(contentRunsOn(doc)).toEqual(["web-apps", "android"]);
				expect(findings(slot, condition, doc)).toEqual([]);
				// The same comparison in a shared list filter runs on the device too.
				expect(findings(FILTER(chosen.members), condition, doc)).toMatchObject([
					{
						reason: "platform-unavailable",
						platform: { feature: "web-case-property-read" },
					},
				]);
			}
		},
	);

	it.each([PREDICATE, searchFilter])(
		"checks the chosen case property supplied by the device in $slot",
		(slot) => {
			const condition = eq(
				member(name),
				chosenCaseProperty(chosen.households, "household", name),
			);
			const doc = searchWith(slot, condition);
			const path = ["right", "project", "value"];
			expect(
				platformFeatureUses(doc, {
					features: new Set(["web-case-property-read"]),
				}),
			).toMatchObject([{ site: { ref: slot, path } }]);
			expect(findings(slot, condition, doc)).toMatchObject([
				{
					path,
					reason: "platform-unavailable",
					platform: { feature: "web-case-property-read", platform: "android" },
				},
			]);
			const web = editDoc(doc, (draft) => {
				draft.appSettings.runsOnlyOn = "web-apps";
			});
			expect(findings(slot, condition, web)).toEqual([]);
		},
	);
});

it("uses device coercions inside the value of a server Search", () => {
	for (const filter of [
		eq(prop("member", "age"), literal("1")),
		eq(prop("member", "village_name"), literal(3)),
		isIn(prop("member", "age"), literal("1")),
	]) {
		const projected: Expression = {
			kind: "project",
			of: {
				kind: "cases",
				source: "casedb",
				where: [eq(caseRowType, caseType("member")), filter],
			},
			value: prop("member", "village_name"),
		};
		const read = eq(member("village_name"), projected);
		expect(codes(PREDICATE, read), said(PREDICATE, read)).toEqual([]);
	}
});

describe("Date closed", () => {
	const closed = member("closed_on");
	it("reads as a date and time where only CommCare's server search runs", () => {
		expect(
			codes(
				PREDICATE,
				gte(closed, datetimeCoerce(term(literal("2026-01-01")))),
			),
		).toEqual([]);
		// A related case is read where the search runs too.
		expect(
			codes(
				PREDICATE,
				exists(
					ancestorPath(relationStep("parent")),
					gte(
						term(prop("household", "closed_on")),
						datetimeCoerce(term(literal("2026-01-01"))),
					),
				),
			),
		).toEqual([]);
	});
	it("is refused wherever a device reads it", () => {
		const filter = findings(
			FILTER(chosen.members),
			gte(closed, datetimeCoerce(term(literal("2026-01-01")))),
		);
		expect(filter).toMatchObject([
			{
				code: "closed-on-not-on-device",
				message:
					"Date closed is known only to CommCare's server search, so it can't be read here. Case status shows whether a case is closed.",
			},
		]);
		// The chosen household is the device's casedb row, even in a search.
		expect(
			codes(
				PREDICATE,
				eq(
					member("village_name"),
					chosenCaseProperty(chosen.households, "household", "closed_on"),
				),
			),
		).toContain("closed-on-not-on-device");
	});
});

describe("a case's location ID", () => {
	// CommCare HQ keeps a case's location as its own column, which its case
	// search indexes nothing of (`corehq/pillows/case_search.py::
	// _get_case_properties`), while a device holds it as a property.
	const location = member("location_id");
	it("is refused where CommCare's server search reads it", () => {
		expect(
			findings(PREDICATE, eq(location, term(literal("district-7")))),
		).toMatchObject([
			{
				code: "location-not-in-search",
				message:
					"A case's location ID is kept on the device but not in CommCare's server search, so a search can't read it. A property of your own can hold the same value for searching.",
			},
		]);
	});
	it("reads as text wherever a device reads it, a chosen case in a search among them", () => {
		expect(
			codes(FILTER(chosen.members), eq(location, term(literal("district-7")))),
		).toEqual([]);
		expect(
			codes(
				PREDICATE,
				eq(
					member("village_name"),
					chosenCaseProperty(chosen.households, "household", "location_id"),
				),
			),
		).toEqual([]);
		expect(codes(DISPLAY, eq(location, term(literal("x"))))).not.toContain(
			"location-not-in-search",
		);
	});
});

describe("the record's case type", () => {
	it("compares as equal or not equal with the app's case types", () => {
		expect(
			codes(FILTER(chosen.members), eq(caseRowType, caseType("member"))),
		).toEqual([]);
		expect(
			codes(FILTER(chosen.members), eq(caseRowType, term(literal("member")))),
		).toEqual([]);
	});
	it("refuses an ordering and a type the app doesn't have", () => {
		expect(
			codes(FILTER(chosen.members), gt(caseRowType, term(literal("a")))),
		).toEqual(["case-type-ordering"]);
		expect(
			codes(
				FILTER(chosen.members),
				between(caseRowType, {
					lower: term(literal("a")),
					upper: term(literal("z")),
				}),
			),
		).toEqual(["case-type-ordering"]);
		expect(
			findings(FILTER(chosen.members), eq(caseRowType, term(literal("ghost")))),
		).toMatchObject([{ code: "unknown-case-type", path: ["right"] }]);
		expect(
			findings(
				FILTER(chosen.members),
				isIn(caseRowType, literal("member"), literal("ghost")),
			),
		).toMatchObject([{ code: "unknown-case-type", path: ["values", 1] }]);
	});
	it("needs a case row", () => {
		expect(
			codes(
				{
					entity: "module",
					uuid: chosen.members,
					slot: "module_display_condition",
				},
				eq(caseRowType, caseType("member")),
			),
		).toEqual(["arm-unavailable", "arm-unavailable"]);
	});
});

describe("a number as a date", () => {
	it("refuses a date and time from a fraction only where a device works it out", () => {
		const fraction = gte(
			member("seen"),
			datetimeCoerce(term(literal(19000.5))),
		);
		expect(codes(PREDICATE, fraction)).toEqual([]);
		for (const blank of [null, ""])
			expect(
				codes(FILTER(chosen.members), datetimeCoerce(term(literal(blank)))),
			).toContain("incompatible-values");
		expect(codes(FILTER(chosen.members), fraction)).toEqual([
			"epoch-fraction-on-device",
		]);
		expect(
			codes(
				FILTER(chosen.members),
				gte(member("seen"), datetimeCoerce(term(literal(19000)))),
			),
		).toEqual([]);
	});
});

describe("a list of values", () => {
	const list = (...values: string[]): Expression => ({
		kind: "value-list",
		items: values.map((value) => term(literal(value))) as [
			Expression,
			...Expression[],
		],
	});
	it("compares as equal to a case value in a search field's condition", () => {
		expect(
			codes(PREDICATE, eq(member("village_name"), list("a", "b"))),
		).toEqual([]);
		expect(codes(PREDICATE, eq(caseRowType, list("member")))).toEqual([]);
	});
	it("holds its items to the case value's kind and stays out of a device's list", () => {
		expect(codes(PREDICATE, eq(member("age"), list("a")))).toEqual([
			"incompatible-values",
		]);
		expect(
			codes(FILTER(chosen.members), eq(member("village_name"), list("a"))),
		).toEqual(["arm-unavailable"]);
	});
});

describe("a value in place of a choice", () => {
	const selected = (value: Expression): Expression => ({
		kind: "multi-select-contains",
		property: prop("member", "tags"),
		values: [value],
		quantifier: "any",
	});
	it("keeps quoted choice values on devices and numeric tokens in server Search", () => {
		const tags = prop("member", "tags");
		const quoted = multiSelectAll(
			tags,
			literal(false),
			qualifiedLiteral("1", "text"),
			qualifiedLiteral("2.5", "multi_select"),
		);
		const numbers = multiSelectAll(
			tags,
			literal(false),
			qualifiedLiteral(1, "text"),
			qualifiedLiteral(2.5, "multi_select"),
		);
		for (const slot of [DISPLAY, FILTER(chosen.members)]) {
			expect(findings(slot, quoted)).toEqual([]);
			expect(findings(slot, numbers)).toMatchObject([
				{ code: "incompatible-values", path: ["values", 1] },
				{ code: "incompatible-values", path: ["values", 2] },
			]);
		}
		expect(findings(PREDICATE, numbers)).toEqual([]);
		const server = multiSelectAny(tags, literal(1), {
			kind: "literal",
			value: "2.50",
			serverNumber: true,
		});
		expect(findings(PREDICATE, server)).toEqual([]);
	});
	it("checks the selection a call returns and leaves its numeric wait alone", () => {
		const filter = FILTER(chosen.villages);
		const selection = (value: string | number): Expression => ({
			kind: "multi-select-contains",
			property: {
				kind: "call",
				fn: "sleep",
				args: [term(literal(0)), term(qualifiedLiteral(value, "multi_select"))],
			},
			quantifier: "any",
			values: [literal("1")],
		});
		expect(findings(filter, selection("1"))).toEqual([]);
		expect(findings(filter, selection(1))).toMatchObject([
			{ code: "incompatible-values", path: ["property", "call", "args", 1] },
		]);
	});
	it("checks the value a choice calculation returns, leaving its numeric test alone", () => {
		const choice = (fallback: string | number) =>
			selected(
				ifExpr(
					eq(member("age"), term(literal(1))),
					term(qualifiedLiteral("a", "single_select")),
					term(qualifiedLiteral(fallback, "single_select")),
				),
			);
		expect(findings(DISPLAY, choice("2"))).toEqual([]);
		expect(findings(DISPLAY, choice(2))).toMatchObject([
			{ code: "incompatible-values", path: ["values", 0, "if", "else"] },
		]);
	});
	it("takes text or a choice, and on a device a single choice", () => {
		expect(codes(PREDICATE, selected(lookup))).toEqual([]);
		expect(codes(PREDICATE, selected(double(lookup)))).toEqual([
			"runtime-selected-value-type",
		]);
		expect(codes(FILTER(chosen.members), selected(lookup))).toEqual([
			"runtime-selected-value-on-device",
		]);
		expect(
			codes(
				FILTER(chosen.members),
				selected(chosenCaseProperty(chosen.households, "household", "kind")),
			),
		).toEqual([]);
	});
	it("refuses on a device a value of no type, which prints as the blank text does", () => {
		const blank = (value: string | null): Expression => ({
			kind: "coalesce",
			values: [term(literal(value))],
		});
		expect(codes(FILTER(chosen.members), selected(blank(null)))).toEqual([
			"runtime-selected-value-on-device",
		]);
		expect(codes(FILTER(chosen.members), selected(blank("")))).toEqual([
			"runtime-selected-value-on-device",
		]);
		expect(codes(PREDICATE, selected(blank(null)))).toEqual([]);
	});
});

describe("a value in place of a distance", () => {
	const center = term(literal("1 2"));
	it("takes a number for the radius and text or a single choice for the unit", () => {
		expect(
			codes(
				PREDICATE,
				within(prop("member", "home"), center, double(lookup), lookup),
			),
		).toEqual([]);
		expect(
			codes(PREDICATE, within(prop("member", "home"), center, lookup, "miles")),
		).toEqual(["distance-not-numeric"]);
		expect(
			codes(
				PREDICATE,
				within(prop("member", "home"), center, 5, double(lookup)),
			),
		).toEqual(["distance-unit-type"]);
	});
});

describe("a choice between clauses", () => {
	const choice = ifExpr(
		eq(term(sessionUser("user_type")), term(literal("supervisor"))),
		matchAll(),
		eq(member("age"), term(literal(5))),
	);
	it("is admitted where CommCare's search reads the slot", () => {
		expect(codes(PREDICATE, choice)).toEqual([]);
		expect(codes(FILTER(chosen.members), choice)).toEqual([]);
		expect(
			codes(
				PREDICATE,
				switchExpr(
					term(sessionUser("user_type")),
					[switchCase(literal("a"), matchAll())],
					eq(member("age"), term(literal(5))),
				),
			),
		).toEqual([]);
	});
	it("is the device's own node test in a list no search reads", () => {
		// A device list evaluates its filter as a bracket over each case node
		// (`caseDatumNodeTest.ts::needsCaseDatumNodeTest`), where a choice
		// between clauses runs as Core runs it.
		expect(
			codes(
				FILTER(chosen.villages),
				ifExpr(
					eq(term(sessionUser("user_type")), term(literal("supervisor"))),
					matchAll(),
					eq(term(prop("village", "region")), term(literal("north"))),
				),
			),
		).toEqual([]);
	});
});

describe("the case chosen in an earlier menu", () => {
	const villageOfHousehold = eq(
		member("village_name"),
		chosenCaseProperty(chosen.households, "household", "village_name"),
	);
	it("is read where the list's entries choose it before the list", () => {
		expect(codes(FILTER(chosen.members), villageOfHousehold)).toEqual([]);
		expect(codes(PREDICATE, villageOfHousehold)).toEqual([]);
		expect(
			codes(
				FILTER(chosen.members),
				eq(term(literal("x")), chosenCase(chosen.villages)),
			),
		).toEqual([]);
		// A case-first form's menu holds its own module's choice too.
		expect(codes(DISPLAY, eq(member("age"), term(literal(3))))).toEqual([]);
		expect(codes(DISPLAY, villageOfHousehold)).toEqual([]);
	});
	it("refuses the list's own case, a later menu and a choice the entries keep apart", () => {
		expect(
			findings(
				FILTER(chosen.members),
				eq(term(literal("x")), chosenCase(chosen.members)),
			),
		).toMatchObject([
			{
				code: "datum-not-supplied",
				reason: "not-before",
				chosen: { carrier: "case-list", module: chosen.members },
			},
		]);
		expect(
			findings(
				FILTER(chosen.households),
				eq(
					term(prop("household", "village_name")),
					chosenCaseProperty(chosen.villages, "village", "region"),
				),
			),
		).toMatchObject([
			{
				code: "datum-not-supplied",
				reason: "differs",
				chosen: {
					carrier: "case-list",
					module: chosen.villages,
					otherModule: chosen.members,
				},
			},
		]);
		const parentless = editDoc(searchDoc(), (draft) => {
			draft.modules[chosen.members].parentCaseModuleUuid = undefined;
		});
		expect(findings(PREDICATE, villageOfHousehold, parentless)).toMatchObject([
			{
				code: "datum-not-supplied",
				reason: "not-before",
				chosen: { carrier: "search" },
			},
		]);
	});
	it("refuses a several-case menu's choice and a forms-first menu", () => {
		const several = editDoc(searchDoc(), (draft) => {
			draft.modules[chosen.households].caseListConfig = {
				...caseListConfig([]),
				selection: { kind: "multiple", maximum: 3 },
			};
		});
		expect(
			findings(FILTER(chosen.members), villageOfHousehold, several),
		).toMatchObject([{ code: "datum-not-supplied", reason: "several-cases" }]);
		const formsFirst = editDoc(searchDoc(), (draft) => {
			draft.forms[chosen.memberForm].type = "registration";
		});
		expect(
			findings(
				DISPLAY,
				eq(term(literal("x")), chosenCase(chosen.households)),
				formsFirst,
			),
		).toMatchObject([
			{
				code: "datum-not-supplied",
				reason: "not-before",
				chosen: { carrier: "form-display-condition" },
			},
		]);
	});
	it("is typed by the menu's case type", () => {
		expect(
			codes(
				FILTER(chosen.members),
				eq(
					member("village_name"),
					chosenCaseProperty(chosen.households, "household", "nothing"),
				),
			),
		).toEqual(["unknown-property"]);
		expect(
			codes(
				FILTER(chosen.members),
				gt(
					chosenCaseProperty(chosen.households, "household", "visit_day"),
					term(literal("soon")),
				),
			),
		).toEqual(["ordered-values"]);
		expect(
			codes(
				FILTER(chosen.members),
				gt(
					chosenCaseProperty(chosen.households, "household", "visit_day"),
					dateCoerce(term(literal("2026-01-01"))),
				),
			),
		).toEqual([]);
	});
	it("is no read of a menu's display condition or a calculated column", () => {
		expect(
			codes(
				{
					entity: "module",
					uuid: chosen.members,
					slot: "module_display_condition",
				},
				eq(term(literal("x")), chosenCase(chosen.households)),
			),
		).toEqual(["case-data-unavailable"]);
	});
});

describe("reads held for import", () => {
	const anyHousehold: Expression = {
		kind: "project",
		of: {
			kind: "cases",
			source: "casedb",
			where: [eq(caseRowType, caseType("household"))],
		},
		value: { kind: "prop", caseType: "household", property: "village_name" },
	};
	it("are admitted only in a value the device works out for a search", () => {
		expect(codes(PREDICATE, eq(member("village_name"), anyHousehold))).toEqual(
			[],
		);
		const inList = eq(member("village_name"), anyHousehold);
		expect(
			codes(FILTER(chosen.members), inList),
			said(FILTER(chosen.members), inList),
		).toEqual(["arm-unavailable"]);
	});
});

describe("a read of whatever case a link reaches", () => {
	it.each(["own", "reached", "wrapped"] as const)(
		"counts and checks a Web-only %s property exactly once in a device filter",
		(kind) => {
			const doc = editDoc(chosenCaseDoc(), (draft) => {
				draft.caseTypes
					?.find((type) => type.name === "member")
					?.properties.push({
						name: "Ა",
						label: proseText("Region"),
						data_type: "text",
					});
			});
			const property = prop("member", "Ა");
			const filter = match(
				kind === "reached"
					? {
							...property,
							via: { kind: "ancestor", via: [{ identifier: "home" }] },
							readReached: true,
						}
					: kind === "wrapped"
						? term(property)
						: property,
				"x",
				"starts-with",
			);
			const app = withFilter(doc, filter);
			expect(contentRunsOn(app)).toEqual(["web-apps"]);
			expect(
				platformFeatureUses(app, {
					features: new Set(["web-case-property-read"]),
				}),
			).toMatchObject([
				{
					site: { ref: FILTER(chosen.members), path: ["property"] },
				},
			]);
			const declared = (runsOnlyOn: "web-apps" | "android") =>
				editDoc(app, (draft) => {
					draft.appSettings.runsOnlyOn = runsOnlyOn;
				});
			expect(
				findings(FILTER(chosen.members), filter, declared("android")),
			).toMatchObject([
				{
					reason: "platform-unavailable",
					platform: { feature: "web-case-property-read", platform: "android" },
				},
			]);
			expect(
				findings(FILTER(chosen.members), filter, declared("web-apps")),
			).toEqual([]);
		},
	);

	const reached = (identifier: string): Expression => ({
		kind: "term",
		term: {
			kind: "prop",
			caseType: "member",
			property: "village_name",
			via: { kind: "ancestor", via: [{ identifier }] },
			readReached: true,
		},
	});
	const north = term(literal("North"));
	it.each(["home", "parent"])(
		"is refused by name where HQ's server search runs, through %s",
		(identifier) => {
			// CSQL's relation lift names the type the app declares for the link,
			// so it has no spelling of a reached read and would throw on one.
			for (const slot of [PREDICATE, FILTER(chosen.members)]) {
				const errors = findings(slot, eq(reached(identifier), north));
				expect(errors.map((error) => [error.code, error.reason])).toEqual([
					["relation-destination", "reached-in-search"],
				]);
			}
			const findingsOf = runValidation(
				withFilter(searchDoc(), eq(reached(identifier), north)),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(findingsOf.map((finding) => finding.message).join("\n")).toContain(
				"A search can't read whichever record a link reaches",
			);
		},
	);
	it("is read on the device where no search runs", () => {
		expect(
			findings(
				FILTER(chosen.members),
				eq(reached("home"), north),
				chosenCaseDoc(),
			),
		).toEqual([]);
	});
});

describe("a read of the saved `name` leaf", () => {
	// Core answers a case row's `name` step with the saved `name` leaf
	// (`CaseChildElement.buildAndCacheInternalTree`), and CommCare HQ's case
	// search reads `name` as the case's name, where no case it searches holds
	// a `name` property (`case_search/const.py::INDEXED_METADATA_BY_KEY`,
	// `update_strategy.py::_apply_update_action`).
	const leaf = eq(
		term({ kind: "prop", caseType: "member", property: "name" }),
		term(literal("Asha")),
	);
	it("is refused where HQ's server search runs, with the case's name offered", () => {
		for (const slot of [PREDICATE, FILTER(chosen.members)]) {
			const errors = findings(slot, leaf);
			expect(errors.map((error) => [error.code, error.reason])).toEqual([
				["property-scope", "saved-name-in-search"],
			]);
			expect(errors[0]?.message).toBe(SEARCH_NAME_READ_REFUSAL);
			expect(errors[0]?.message).toContain("You can search by case_name");
		}
	});
	it("is read on the device where no search runs, where a saved form wrote it", () => {
		const doc = structuredClone(chosenCaseDoc());
		doc.caseTypes
			?.find((type) => type.name === "member")
			?.properties.push({ name: "name", label: proseText("Saved name") });
		expect(
			findings(FILTER(chosen.members), leaf, settledCopyOf(freeze(doc, true))),
		).toEqual([]);
	});
	it("leaves the case's name readable in a search, in either of HQ's words", () => {
		for (const searchNameAlias of [undefined, true] as const)
			expect(
				findings(
					PREDICATE,
					eq(
						term({
							kind: "prop",
							caseType: "member",
							property: "case_name",
							...(searchNameAlias && { searchNameAlias }),
						}),
						term(literal("Asha")),
					),
				),
			).toEqual([]);
	});
});

/** `doc` with the Members list filtered by `filter`. */
function withFilter(doc: BlueprintDoc, filter: Expression): BlueprintDoc {
	return editDoc(doc, (draft) => {
		const members = draft.modules[chosen.members];
		members.caseListConfig = {
			...(members.caseListConfig ?? caseListConfig([])),
			filter,
		};
	});
}

describe("what both search slots refuse wherever the value sits", () => {
	it("refuses a computed date format and a number of a date in a value the device works out", () => {
		// Postgres compiles both slots, and the fold would hand it neither.
		for (const slot of [PREDICATE, FILTER(chosen.members)]) {
			expect(
				codes(
					slot,
					eq(
						member("village_name"),
						concat(formatDate(member("dob"), concat(lookup))),
					),
				),
			).toContain("format-date-pattern-not-fixed");
			expect(
				codes(
					slot,
					eq(
						member("age"),
						arith("+", double(member("dob")), term(literal(1))),
					),
				),
			).toContain("text-or-number-value");
		}
	});
});

describe("the values a device works out before the search runs", () => {
	const visited = (expression: Expression) => {
		const ctx = slotContext(searchDoc(), PREDICATE, new Map());
		if (ctx === undefined) throw new Error("The slot has no owner here.");
		const out: {
			kind: string;
			path: readonly (string | number)[];
			within: string;
		}[] = [];
		walkSearchRuntimeValues(expression, ctx, (value, _context, path, within) =>
			out.push({ kind: value.kind, path, within }),
		);
		return out;
	};
	it("include today, the worker's day, and leave HQ's own value functions", () => {
		expect(visited(gte(member("dob"), today()))).toEqual([
			{ kind: "today", path: ["right"], within: "server-value" },
		]);
		expect(visited(gte(member("seen"), now()))).toEqual([]);
	});
	it("include a choice's condition and a clause that reads no case", () => {
		expect(
			visited(
				ifExpr(
					eq(term(sessionUser("user_type")), term(literal("a"))),
					matchAll(),
					eq(member("age"), term(literal(5))),
				),
			),
		).toEqual([{ kind: "eq", path: ["if", "cond"], within: "query" }]);
	});
});
