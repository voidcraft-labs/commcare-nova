// components/builder/case-list-config/__tests__/searchOrderKey.test.ts
//
// A typed "Saved index key" is checked in the field before it is committed:
// the order's commit handler used to parse the order with the term schema and
// throw on a key the schema refuses, saving nothing and saying nothing.

import { describe, expect, it } from "vitest";
import {
	searchFilterOrderSchema,
	searchRequestOrderSchema,
} from "@/lib/domain/modules";
import { typedIndexKeyProblem } from "../canvas/searchOrderKey";

const KEYS = [
	"",
	"visit:date",
	"a,b",
	"-score",
	"+score",
	"score-",
	"status",
	"visit_date_sort",
	"Weird Key",
	"x".repeat(300),
];

function typedTerm(property: string) {
	return {
		property,
		literalKey: true as const,
		comparison: "text" as const,
		direction: "ascending" as const,
	};
}

describe("typedIndexKeyProblem", () => {
	it("admits exactly the non-blank keys the order schemas hold", () => {
		for (const key of KEYS) {
			const held =
				searchRequestOrderSchema.safeParse([typedTerm(key)]).success &&
				searchFilterOrderSchema.safeParse([typedTerm(key)]).success;
			expect(typedIndexKeyProblem(key) === undefined, JSON.stringify(key)).toBe(
				held && key !== "",
			);
		}
	});

	it("says why each refused key cannot be saved", () => {
		expect(typedIndexKeyProblem("visit:date")).toMatch(/colon or a comma/);
		expect(typedIndexKeyProblem("a,b")).toMatch(/colon or a comma/);
		expect(typedIndexKeyProblem("-score")).toMatch(/start with \+ or -/);
		expect(typedIndexKeyProblem("")).toMatch(/can't be blank/);
	});

	it("is what made the menu's request order throw before", () => {
		expect(() =>
			searchRequestOrderSchema.parse([typedTerm("visit:date")]),
		).toThrow();
	});
});
