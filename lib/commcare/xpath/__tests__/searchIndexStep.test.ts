import { describe, expect, it } from "vitest";
import { searchIndexStepKey } from "../searchIndexStep";

describe("an HQ query function's literal index key", () => {
	it.each([
		["status[1]", "status[1]"],
		["status[١٩]", "status[19]"],
		["status[$ pref : row]", "status[$pref:row]"],
		["status[$row/a/b]", "status[$row/a/b]"],
		["status[(a/b)/c/d]", "status[a/b/c/d]"],
		["status[f()//a/b]", "status[f()//a/b]"],
		["status[$row//a//b]", "status[$row//a//b]"],
		["status[((a)[1])[2]]", "status[(a)[1][2]]"],
		["status[((a/b)[1])[2]]", "status[(a/b)[1][2]]"],
		["status[🫩='🫩']", String.raw`status[🫩='\U0001fae9']`],
		[`status[@id = "O'Neil"]`, `status[@id="O'Neil"]`],
		["status[2 mod 3]", "status[2 mod 3]"],
		["status[concat('x', n:f())]", "status[concat('x',n:f())]"],
		["status[/a/b[1][2]]", "status[/a/b[1][2]]"],
		["status[/]", "status[/None]"],
		["status[a/b[1]]", "status[a/b[1]]"],
		["foo::status[1]", "foo::status[1]"],
		["status[𝒜]", "status[𝒜]"],
		["status[the : property]", "status[the:property]"],
		[
			'child :: status[@id = "A B" and value = 02.0][01]',
			"child::status[@id='A B' and value=2.0][1]",
		],
		["status[(a or b)[1]]", "status[(a or b)[1]]"],
		["attribute::status", "attribute::status"],
		["p:*[@stage = 'new']", "p:*[@stage='new']"],
		[
			"processing-instruction('data source')",
			"processing-instruction(data source)",
		],
		[
			"status[.//value and value = -0.00001]",
			"status[.//value and value=-1e-05]",
		],
	])("converts %s to %s", (source, key) => {
		expect(searchIndexStepKey(source)).toBe(key);
	});

	it("observes the pinned Python integer token boundary even with leading zeroes", () => {
		expect(searchIndexStepKey(`status[${"0".repeat(4299)}7]`)).toBe(
			"status[7]",
		);
		expect(searchIndexStepKey(`status[${"0".repeat(4300)}7]`)).toBeUndefined();
	});

	it.each([
		"status/other",
		"(status)[1]",
		"status, 'ok'",
		"starts-with(status, '')",
		"status[#form/input]",
		"status[a/f()]",
		"status[. [1]]",
		"status[node(2)]",
		"status[État]",
		"status[2mod3]",
		"status[a/.[1]]",
		"status[a/..[1]]",
		"status[concat('x', f())]",
	])("rejects the non-step %s", (source) =>
		expect(searchIndexStepKey(source)).toBeUndefined(),
	);
});
