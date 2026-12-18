// components/builder/case-list-config/__tests__/searchOrderKey.test.ts
//
// A typed "Saved index key" is checked in the field before it is committed:
// the order's commit handler used to parse the order with the term schema and
// throw on a key the schema refuses, saving nothing and saying nothing.

import { describe, expect, it } from "vitest";
import { searchFilterKeepsTarget } from "@/lib/doc/commitVerdicts";
import {
	searchFilterOrderSchema,
	searchRequestOrderSchema,
} from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import { typedIndexKeyProblem } from "../canvas/searchOrderKey";
import { searchRequestProperties } from "../searchRequestProperties";

const KEYS = [
	"",
	"visit:date",
	"a,b",
	"-score",
	"+score",
	"score-",
	"status",
	"first.name",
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

it("offers only searchable authored properties for related IDs and order", () => {
	const properties = searchRequestProperties(
		[
			{
				name: "patient",
				properties: [
					{ name: "first.name", label: proseText("First name") },
					{ name: "_id", label: proseText("Restored ID") },
					{ name: "location_id", label: proseText("Location") },
					{ name: "referral_id", label: proseText("Referral") },
				],
			},
			{
				name: "visit",
				properties: [
					{ name: "referral_id", label: proseText("Visit referral") },
					{ name: "clinic-id", label: proseText("Clinic") },
				],
			},
			{
				name: "worker",
				properties: [{ name: "team_id", label: proseText("Team") }],
			},
		],
		["patient", "visit"],
	);
	expect([...properties.keys()]).toEqual(["referral_id", "clinic-id"]);
	expect(properties.get("referral_id")?.label).toEqual(proseText("Referral"));
});

it("keeps literal filter targets only where they identify that property", () => {
	const matchesHere = (property: string) =>
		searchFilterKeepsTarget({ kind: "property", property });
	const matchesParent = (property: string) =>
		searchFilterKeepsTarget({
			kind: "property",
			property,
			ancestors: [{ identifier: "parent", throughCaseType: "household" }],
		});
	for (const name of [
		"name",
		"case_id",
		"owner_id",
		"_xpath_query",
		"indices.parent",
		"commcare_sort",
	])
		expect(matchesHere(name), name).toBe(false);
	expect(matchesHere("first.name")).toBe(true);
	expect(matchesHere("x_commcare_service_region")).toBe(true);
	expect(matchesParent("first.name")).toBe(true);
	expect(matchesParent("commcare_sort")).toBe(true);
	expect(matchesParent("name")).toBe(false);
});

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
