import { expect, it } from "vitest";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import {
	ancestorPath,
	eq,
	prop,
	relationStep,
	term,
} from "../expression/builders";
import type { Expression } from "../expression/types";
import { visitOpeningProperties } from "../openingDayProperties";

it("follows both the filter and the projected day to the cases that supply them", () => {
	const doc = buildDoc({
		caseTypes: [
			{
				name: "visit",
				parent_type: "patient",
				properties: [{ name: "code", label: "Visit code" }],
			},
			{
				name: "patient",
				properties: [
					{ name: "last_visit", label: "Last visit" },
					{ name: "start", label: "Start" },
				],
			},
		],
	});
	const day: Expression = {
		kind: "project",
		of: {
			kind: "cases",
			source: "casedb",
			first: true,
			where: [
				eq({ kind: "case-row-type" }, { kind: "case-type", caseType: "visit" }),
				eq(prop("visit", "code"), {
					kind: "form-case",
					caseType: "patient",
					property: "last_visit",
				}),
			],
		},
		value: prop("visit", "start", ancestorPath(relationStep("parent"))),
	};
	const reads: string[] = [];
	visitOpeningProperties(doc, day, (type, name) =>
		reads.push(`${type}/${name}`),
	);
	expect(reads.sort()).toEqual([
		"patient/last_visit",
		"patient/start",
		"visit/code",
	]);
});

it("distinguishes a typed link from a read of whichever case the link reaches", () => {
	const doc = buildDoc({
		caseTypes: [
			{
				name: "visit",
				properties: [],
				relations: [
					{ identifier: "site", targetType: "clinic" },
					{ identifier: "site", targetType: "hospital" },
				],
			},
			...["clinic", "hospital", "office"].map((name) => ({
				name,
				properties: [{ name: "start", label: "Start" }],
			})),
		],
	});
	const site = ancestorPath(relationStep("site", "clinic"));
	const start = prop("visit", "start", site);
	const reads = (value: Expression) => {
		const types: string[] = [];
		visitOpeningProperties(doc, value, (type) => types.push(type));
		return types.sort();
	};
	expect(reads(term(start))).toEqual(["clinic"]);
	expect(reads(term({ ...start, readReached: true }))).toEqual([
		"clinic",
		"hospital",
	]);
	expect(reads(term(prop("visit", "date_opened", site)))).toEqual([]);
});
