import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { concat, literal, prop, term } from "@/lib/domain/expression/builders";
import type { CaseListDeviceLookup } from "@/lib/domain/modules";
import { evaluate } from "@/lib/preview/xpath/evaluator";
import {
	androidCompanionListFrame,
	androidCompanionListFrameTexts,
} from "../androidCompanionProtocol";
import {
	androidListLookupExtraValues,
	androidListLookupResult,
	androidListLookupRows,
	rankAndroidCalloutFormulaRows,
} from "../androidListLookup";

it("keeps the Android marker and the ordered fallback semantics", () => {
	const responseKeys = ["first", "second", "third"];
	const extras = new Map([
		["third", "unused"],
		["second", "  fallback  "],
		["first", null],
	]);
	expect(androidListLookupResult({ extras }, responseKeys)).toEqual({
		kind: "unchanged",
	});
	expect(
		androidListLookupResult({ primary: null, extras }, responseKeys),
	).toEqual({ kind: "text", text: "  fallback  " });
	expect(
		androidListLookupResult({ primary: "\t name  \n", extras }, responseKeys),
	).toEqual({ kind: "text", text: " name " });
	expect(
		androidListLookupResult({ primary: "", extras }, responseKeys),
	).toEqual({ kind: "text", text: "" });
	expect(
		androidListLookupResult({ primary: null, matches: [] }, responseKeys),
	).toEqual({ kind: "unchanged" });
	expect(androidListLookupResult(null, responseKeys)).toEqual({
		kind: "unchanged",
	});
});

it("selects authorized rows in companion order and counts even unmatched keys", () => {
	const result = androidListLookupResult(
		{
			matches: [
				{ key: "second", strength: "★★★★★" },
				{ key: "missing", strength: "★★★★" },
				{ key: "first", strength: "★★★" },
				{ key: "second", strength: "★★" },
			],
		},
		[],
	);
	if (result.kind !== "matches")
		throw new Error("Expected an identity response.");
	expect(result.values.size).toBe(3);
	const rows = [
		{ id: "a", key: "first" },
		{ id: "b", key: "second" },
		{ id: "c", key: "unreturned" },
		{ id: "d", key: "second" },
		{ id: "e", key: undefined },
	];
	expect(
		androidListLookupRows(rows, (row) => row.key, result.values).map(
			({ row, strength }) => [row.id, strength],
		),
	).toEqual([
		["b", "★★"],
		["d", "★★"],
		["a", "★★★"],
	]);
	expect(androidListLookupResult({ matches: [] }, [])).toEqual({
		kind: "matches",
		values: new Map(),
	});
});

it("binds a returned lookup to its exact definition and earlier choices", async () => {
	const lookup: CaseListDeviceLookup = {
		action: "org.example.IDENTIFY",
		label: "Identify",
		extras: [{ name: "purpose", value: "test" }],
		responses: ["identifier"],
	};
	const longId = "a".repeat(4096);
	const frame = async (
		definition: CaseListDeviceLookup,
		choices: Record<string, string>,
	) =>
		androidCompanionListFrame(
			...androidCompanionListFrameTexts("list", "persona", choices, definition),
		);
	const original = await frame(lookup, {
		parent: longId,
		ancestor: "household",
	});
	expect(original).toMatch(/^list:[a-f0-9]{64}:[a-f0-9]{64}$/);
	expect(await frame(lookup, { ancestor: "household", parent: longId })).toBe(
		original,
	);
	expect(
		await frame(lookup, { parent: "different", ancestor: "household" }),
	).not.toBe(original);
	expect(
		await frame(
			{ ...lookup, action: "org.example.REPLACE" },
			{ parent: longId, ancestor: "household" },
		),
	).not.toBe(original);
});

it("runs each surviving argument in normal mode and retains the exact legacy spelling until the last control opts in", async () => {
	const moduleUuid = testUuid("device-lookup-wire-module");
	const lookup: CaseListDeviceLookup = {
		action: "org.example.IDENTIFY",
		label: "Identify",
		extras: [
			{ name: "limit", shadowedText: ")" },
			{ name: "region", legacyText: "North district" },
			{
				name: "limit",
				compactSum: true,
				expression: {
					kind: "arith",
					op: "+",
					left: { kind: "term", term: { kind: "literal", value: 1 } },
					right: { kind: "term", term: { kind: "literal", value: 2 } },
				},
				savedSpelling: "1+2",
			},
			{
				name: "threshold",
				uuid: testUuid("lookup-threshold"),
				formula: {
					kind: "arith",
					op: "*",
					left: term(literal(3)),
					right: term(literal(4)),
				},
				savedSpelling: "3 * 4",
			},
		],
		evaluationControls: [
			{ before: 0, value: "yes" },
			{ before: 4, value: "no" },
		],
		responses: ["identifier"],
	};
	const doc = buildDoc({
		modules: [
			{
				uuid: moduleUuid,
				name: "Visits",
				caseType: "visit",
				caseListConfig: { columns: [], searchInputs: [], deviceLookup: lookup },
			},
		],
	});
	const run = (legacyPlainText: boolean, configured = lookup) =>
		androidListLookupExtraValues({
			doc,
			moduleUuid,
			lookup: configured,
			legacyPlainText,
			session: { context: {}, user: {}, userPropertySlugs: {} },
			sessionData: {},
			caseDatabase: null,
			evaluate: async ({ source, instances }) =>
				evaluate(source, {
					getValue: () => undefined,
					contextPath: "",
					position: undefined,
					resolveXPathInstance: (id) => instances.get(id),
				}),
		});
	expect(await run(false)).toEqual([
		["limit", "3"],
		["threshold", "12"],
	]);
	expect(await run(true)).toEqual([
		["limit", "1+2"],
		["region", "North district"],
		["threshold", "3 * 4"],
	]);
	expect(
		await run(true, {
			...lookup,
			evaluationControls: [
				{ before: 0, value: "no" },
				{ before: 4, value: "yes" },
			],
		}),
	).toEqual([
		["limit", "3"],
		["threshold", "12"],
	]);
	const retained = {
		...lookup,
		extras: [
			{ name: "limit", legacyText: "3 * 4", legacyLiteral: true as const },
		],
	};
	expect(await run(true, retained)).toEqual([["limit", "3 * 4"]]);
	expect(await run(false, retained)).toEqual([["limit", "12"]]);
});

it("uses the current remote row without adding it to the restored case database", () => {
	const moduleUuid = testUuid("device-lookup-remote-row");
	const lookup: CaseListDeviceLookup = {
		action: "org.example.IDENTIFY",
		label: "Identify",
		extras: [{ name: "purpose", value: "test" }],
		responses: ["identifier"],
		resultHeading: "Match",
		resultFormula: concat(
			term(prop("visit", "case_name")),
			term(literal("-")),
			{ kind: "count", via: { kind: "cases", source: "casedb", where: [] } },
		),
	};
	const doc = buildDoc({
		caseTypes: [{ name: "visit", properties: [] }],
		modules: [
			{
				uuid: moduleUuid,
				name: "Visits",
				caseType: "visit",
				caseListConfig: { columns: [], searchInputs: [], deviceLookup: lookup },
			},
		],
	});
	const row = (case_id: string, case_name: string) => ({
		case_id,
		case_name,
		case_type: "visit",
		status: "open" as const,
		owner_id: "worker",
		app_id: "app",
		opened_on: null,
		modified_on: null,
		closed_on: null,
		external_id: null,
		parent_case_id: null,
		properties: {},
		calculated: {},
	});
	const restored = row("local", "Local");
	const candidate = { ...row("remote", "Remote"), heldOnDevice: false };
	const matched = rankAndroidCalloutFormulaRows({
		lookup,
		doc,
		moduleUuid,
		rows: [candidate],
		values: new Map([
			["Remote-2", "wrong"],
			["Remote-1", "correct"],
		]),
		caseDatabase: { rows: [restored], indices: [] },
		searchResults: { rows: [{ ...candidate, indices: [] }], totalMatches: 1 },
		session: { context: {}, user: {}, userPropertySlugs: {} },
		sessionData: {},
	});
	expect(matched).toEqual([
		{ ...candidate, calculated: { "android-callout-strength": "correct" } },
	]);
});
