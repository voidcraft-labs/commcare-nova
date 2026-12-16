import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	advancedSearchInputDef,
	type BlueprintDoc,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	concat,
	dateCoerce,
	type Expression,
	literal,
	matchAll,
	now,
	prop,
	term,
	today,
} from "@/lib/domain/expression";
import {
	admittedCaseListDoc,
	findings,
	withSearchInputs,
} from "./caseListRuleFixture";

/** `doc` declared to run in Web Apps alone. */
function inWebApps(doc: BlueprintDoc): BlueprintDoc {
	return produce(doc, (draft) => {
		draft.appSettings.runsOnlyOn = "web-apps";
	});
}

describe("search starting-value admission", () => {
	it.each(["simple", "advanced"] as const)(
		"refuses a case read on the %s arm before generic typing",
		(kind) => {
			const options = { default: term(prop("patient", "case_name")) };
			const input =
				kind === "simple"
					? simpleSearchInputDef(
							testUuid("p"),
							"name",
							"Name",
							"text",
							"case_name",
							options,
						)
					: advancedSearchInputDef(
							testUuid("p"),
							"name",
							"Name",
							"text",
							matchAll(),
							options,
						);
			const result = findings(withSearchInputs(admittedCaseListDoc(), [input]));
			expect(result.map((error) => error.code)).toEqual([
				"CASE_LIST_SEARCH_INPUT_DEFAULT_CASE_DATA_UNAVAILABLE",
			]);
			expect(result[0].details).toMatchObject({
				inputUuid: testUuid("p"),
				slot: "caseListConfig.searchInputs[0].default",
			});
		},
	);
	it.each([
		// Core converts a Search prompt's evaluated starting value to text
		// before the widget reads it
		// (`RemoteQuerySessionManager::initUserInputValues`), so a text widget
		// takes a date as well as its text.
		{ type: "text", value: today(), valid: true },
		{ type: "text", value: concat(today()), valid: true },
		{ type: "date", value: now(), valid: false },
		{ type: "date", value: dateCoerce(now()), valid: true },
		{ type: "date", value: today(), valid: true },
		{ type: "text", value: undefined, valid: true },
	] satisfies {
		type: "text" | "date";
		value: Expression | undefined;
		valid: boolean;
	}[])("$type with $value.kind", ({ type, value, valid }) => {
		const input = simpleSearchInputDef(
			testUuid("p"),
			"q",
			"Query",
			type,
			type === "date" ? "date_opened" : "case_name",
			{ default: value },
		);
		const doc = withSearchInputs(admittedCaseListDoc(), [input]);
		// A single-date Search field runs in Web Apps alone.
		const result = findings(type === "date" ? inWebApps(doc) : doc);
		expect(result.map((error) => error.code)).toEqual(
			valid ? [] : ["CASE_LIST_SEARCH_INPUT_DEFAULT_TYPE_ERROR"],
		);
		if (!valid) expect(result[0].details?.expectedType).toBe(type);
	});
	it("retains each failing input identity in one candidate", () => {
		const inputs = ["first", "second"].map((name) =>
			simpleSearchInputDef(testUuid(name), name, name, "date", "date_opened", {
				default: now(),
			}),
		);
		const doc = withSearchInputs(admittedCaseListDoc(), inputs);
		// A single-date Search field runs in Web Apps alone.
		const result = findings(inWebApps(doc));
		expect(
			result.map((error) => ({
				code: error.code,
				id: error.details?.inputUuid,
			})),
		).toEqual(
			inputs.map((input) => ({
				code: "CASE_LIST_SEARCH_INPUT_DEFAULT_TYPE_ERROR",
				id: input.uuid,
			})),
		);
	});
});

describe("starting values that need the project space's Search setting", () => {
	// An active starting value needs the setting on and an inactive one needs
	// it off, for the whole project space.
	it("names the menu itself when its own fields need the setting both on and off", () => {
		const [active, held] = ["active", "inactive"].map((name) =>
			simpleSearchInputDef(
				testUuid(`start-${name}`),
				name,
				name,
				"text",
				"case_name",
				{ default: term(literal("Ada")) },
			),
		);
		const inactive = { ...held, startingValueInactive: true as const };
		const doc = withSearchInputs(admittedCaseListDoc(), [active, inactive]);
		const menu = doc.modules[doc.moduleOrder[0]];
		const conflicts = findings(doc).filter(
			(error) => error.details?.reason === "incompatible-search-record-types",
		);
		expect(
			conflicts.map((error) => [error.message, error.details?.menuUuid]),
		).toEqual([
			[
				`Search in “${menu.name}” needs one project space setting both on and off. Review its record types, starting values, and behavior after Clear.`,
				menu.uuid,
			],
		]);
	});
});
