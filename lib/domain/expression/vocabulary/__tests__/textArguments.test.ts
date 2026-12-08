/**
 * The arguments the function table says Core reads as text and nothing else
 * (`functions.ts`, `textArguments`). The builder's function card, the public
 * function reference and the authoring guide all tell an author that
 * CommCare stops with an error when one of them is a number, so each named
 * position must be one where Core's own runtime fails for a number: every
 * vector that puts a number or NaN there is Core's failure in every zone the
 * function vector golden records.
 *
 * Plausible failure: a position named here that Core reads through
 * `FunctionUtils.java::toString` (and so answers for a number), which would
 * make Nova warn about a value CommCare runs.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FUNCTION_ROW_ENTRIES } from "../functions";
import { FUNCTION_VECTORS } from "../vectors";

const GOLDEN_DIRECTORY = join(
	process.cwd(),
	"proof/native/core/resources/function-vectors",
);
const GOLDENS = ["utc.json", "new-york.json"].map(
	(name) =>
		JSON.parse(readFileSync(join(GOLDEN_DIRECTORY, name), "utf8")) as {
			readonly zone: string;
			readonly vectors: readonly { id: string; kind: string }[];
		},
);

describe("an argument Core reads as text", () => {
	it("fails in Core's own runtime for every number at that position", () => {
		const positions = FUNCTION_ROW_ENTRIES.flatMap(([fn, row]) =>
			(row.textArguments ?? []).map((position) => ({ fn, position })),
		);
		expect(positions.length).toBeGreaterThan(0);
		for (const { fn, position } of positions) {
			const numbers = FUNCTION_VECTORS.filter((vector) => {
				const arg = vector.args[position];
				return (
					vector.function === fn &&
					(arg?.kind === "number" || arg?.kind === "nan")
				);
			});
			expect(numbers.length, `${fn} argument ${position + 1}`).toBeGreaterThan(
				0,
			);
			for (const golden of GOLDENS) {
				const answers = new Map(
					golden.vectors.map((answer) => [answer.id, answer.kind]),
				);
				for (const vector of numbers)
					expect(answers.get(vector.id), `${golden.zone} ${vector.id}`).toBe(
						"error",
					);
			}
		}
	});
});
