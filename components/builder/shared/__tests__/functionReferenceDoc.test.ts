// The public function reference is the page the function table and its
// admission cells render: a stale page would tell people a function works
// where the builder does not offer it, or leave one out.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CALL_ROWS } from "@/lib/domain/expression";
import { FUNCTION_COPY } from "../functionCallCopy";
import {
	FUNCTION_REFERENCE_PATH,
	renderFunctionReference,
} from "../functionReferenceDoc";

describe("the public function reference", () => {
	it("is the page the table renders (npx tsx scripts/generate-function-reference.ts)", () => {
		expect(readFileSync(FUNCTION_REFERENCE_PATH, "utf8")).toBe(
			renderFunctionReference(),
		);
	});

	it("lists every stored function once", () => {
		const page = renderFunctionReference();
		for (const [fn] of CALL_ROWS)
			expect(page.split(`\n### ${FUNCTION_COPY[fn].label}\n`).length, fn).toBe(
				2,
			);
	});
});
