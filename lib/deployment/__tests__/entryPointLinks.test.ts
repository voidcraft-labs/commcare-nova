import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { entryPointArguments } from "../entryPointLinks";
import type { PublishedEntryPoint } from "../entryPointTypes";

const MODULE = testUuid("patients");
const entry: PublishedEntryPoint = {
	target: { kind: "module", moduleUuid: MODULE },
	uuid: testUuid("entry"),
	id: "visit",
	signature: "not-used-by-argument-encoding",
	requiredSelections: [
		{
			moduleUuid: MODULE,
			caseType: "patient",
			argumentId: "case_id",
			cardinality: "one",
			maximum: 1,
		},
	],
};

it("transports a single external case ID intact and refuses a collection for a single selection", () => {
	const args = entryPointArguments(entry, [
		{ moduleUuid: MODULE, caseIds: ["hq+/中文,?&="] },
	]);
	const decoded = new URLSearchParams(args.toString());
	expect([...decoded]).toEqual([["case_id", "hq+/中文,?&="]]);
	expect(() =>
		entryPointArguments(entry, [{ moduleUuid: MODULE, caseIds: ["a", "b"] }]),
	).toThrow("Choose one case");
	expect(() =>
		entryPointArguments(entry, [
			{ moduleUuid: testUuid("other"), caseIds: ["a"] },
		]),
	).toThrow("Choose one case");
});

it("uses exact ordered case arguments without imposing the list's selection limit", () => {
	const [single] = entry.requiredSelections;
	const released = {
		...entry,
		requiredSelections: [
			{ ...single, cardinality: "multiple" as const, maximum: 2 },
		],
	};
	const caseIds = ["case-z", "case-a", "case-z", "case-b"];
	expect([
		...entryPointArguments(released, [{ moduleUuid: MODULE, caseIds }]),
	]).toEqual([["case_id", "case-z,case-a,case-z,case-b"]]);
	expect(() =>
		entryPointArguments(released, [
			{ moduleUuid: MODULE, caseIds: ["two,ids"] },
		]),
	).toThrow("no commas");
});

it("reports a case ID that the public Web Apps redirect would change", () => {
	expect(() =>
		entryPointArguments(entry, [
			{ moduleUuid: MODULE, caseIds: ["visit one"] },
		]),
	).toThrow("changes spaces to plus signs");
	const operationUuid = testUuid("space-in-new-case-id");
	const released = {
		...entry,
		requiredCreations: [
			{ operationUuid, caseType: "household", argumentId: "new_case" },
		],
	};
	expect(() =>
		entryPointArguments(
			released,
			[{ moduleUuid: MODULE, caseIds: ["visit+one"] }],
			[{ operationUuid, caseId: "new case" }],
		),
	).toThrow("changes spaces to plus signs");
});

it("needs no arguments for an entry point without selections and refuses unsolicited case IDs", () => {
	const noSelections = { ...entry, requiredSelections: [] };
	expect(entryPointArguments(noSelections, []).toString()).toBe("");
	expect(() =>
		entryPointArguments(noSelections, [{ moduleUuid: MODULE, caseIds: ["a"] }]),
	).toThrow("without extra or repeated selections");
});

it("binds a supplied new ID by creation identity in the released frame's argument order", () => {
	const operationUuid = testUuid("new-household");
	const released = {
		...entry,
		requiredCreations: [
			{ operationUuid, caseType: "household", argumentId: "new_household" },
		],
		argumentOrder: ["new_household", "case_id"],
	};
	const selection = [{ moduleUuid: MODULE, caseIds: ["patient-10"] }];
	expect([
		...entryPointArguments(released, selection, [
			{ operationUuid, caseId: "Community+/東" },
		]),
	]).toEqual([
		["new_household", "Community+/東"],
		["case_id", "patient-10"],
	]);
	expect(() => entryPointArguments(released, selection)).toThrow();
	expect(() =>
		entryPointArguments(released, selection, [
			{ operationUuid: testUuid("missing-creation"), caseId: "extra" },
		]),
	).toThrow();
});

it("binds two individual choices from the same published list independently", () => {
	const first = testUuid("first-patient");
	const second = testUuid("second-patient");
	const released = {
		...entry,
		requiredSelections: [
			{
				...entry.requiredSelections[0],
				selectionUuid: first,
				argumentId: "case_id_first",
			},
			{
				...entry.requiredSelections[0],
				selectionUuid: second,
				argumentId: "case_id_second",
			},
		],
	};
	expect([
		...entryPointArguments(released, [
			{ moduleUuid: MODULE, selectionUuid: second, caseIds: ["patient-b"] },
			{ moduleUuid: MODULE, selectionUuid: first, caseIds: ["patient-a"] },
		]),
	]).toEqual([
		["case_id_first", "patient-a"],
		["case_id_second", "patient-b"],
	]);
	expect(() =>
		entryPointArguments(released, [
			{ moduleUuid: MODULE, selectionUuid: second, caseIds: ["patient-b"] },
			{ moduleUuid: MODULE, caseIds: ["patient-a"] },
		]),
	).toThrow("for every argument");
	expect([
		...entryPointArguments(
			{ ...released, requiredSelections: [released.requiredSelections[0]] },
			[{ moduleUuid: MODULE, caseIds: ["patient-a"] }],
		),
	]).toEqual([["case_id_first", "patient-a"]]);
});
