import { expect, it } from "vitest";
import type { CaseListDeviceLookup } from "@/lib/domain/modules";
import {
	androidCompanionListFrame,
	androidCompanionListFrameTexts,
} from "../androidCompanionProtocol";
import {
	androidListLookupResult,
	androidListLookupRows,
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
