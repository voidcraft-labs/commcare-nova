import { expect, it } from "vitest";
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
