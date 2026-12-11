// lib/agent/authoring/__tests__/nodeTestErrors.test.ts
//
// A case node test (a case list filter, a `cond()` test, a yes/no table
// argument) reads its text as a condition, and as a value only when the text
// is no condition at all. A mistake inside a condition must reach the model
// as itself: before, any refusal of the condition fell back to reading the
// text as a value, and the model was told "This slot needs a value" for a
// misspelled property.

import { describe, expect, it } from "vitest";
import { proseText } from "@/lib/domain";
import { recordQueryContext } from "@/lib/domain/expression";
import { AuthoringInputError } from "../errors";
import {
	parseQueryCaseNodeTest,
	type QueryBindings,
} from "../queryExpressions";

const PROPERTIES = new Set(["status", "age"]);

function bindings(caseType = "patient"): QueryBindings {
	const prop = (property: string) => {
		if (!PROPERTIES.has(property))
			throw new AuthoringInputError(
				`Record ${caseType} has no property ${property}.`,
			);
		return { kind: "prop" as const, caseType, property };
	};
	return {
		currentCaseType: caseType,
		choice: (_field, value) => value,
		typeContext: recordQueryContext({
			knownInputs: [],
			currentCaseType: caseType,
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "status", data_type: "text", label: proseText("Status") },
						{ name: "age", data_type: "int", label: proseText("Age") },
					],
				},
			],
		}),
		identity: (_kind, name) => name,
		chosenCaseMenu: () => {
			throw new AuthoringInputError("No chosen case here.");
		},
		openingSupply: () => {
			throw new AuthoringInputError("No opening value here.");
		},
		reference(namespace, path) {
			if (namespace !== "case")
				throw new AuthoringInputError(`No ${namespace} reference here.`);
			return prop(path.join("/"));
		},
		recordProperty: (_type, property) => prop(property),
		forDeviceRecords: (type) => bindings(type),
		forRelation: () => bindings(caseType),
		forTable: () => bindings(caseType),
		forRows: (type) => bindings(type),
	};
}

function refusal(source: string): string {
	try {
		parseQueryCaseNodeTest(source, bindings());
	} catch (error) {
		if (error instanceof AuthoringInputError) return error.message;
		throw error;
	}
	throw new Error(`${source} was read`);
}

describe("parseQueryCaseNodeTest refusals", () => {
	it("names the misspelled property in a comparison", () => {
		expect(refusal("#case/statu = 'open'")).toBe(
			"Record patient has no property statu.",
		);
	});

	it("names it through not(), and() and or()", () => {
		for (const source of [
			"not(#case/statu = 'open')",
			"#case/age > 3 and #case/statu = 'open'",
			"#case/age > 3 or not(#case/statu = 'open')",
		])
			expect(refusal(source), source).toBe(
				"Record patient has no property statu.",
			);
	});

	it("names it in a bare read, which is a value", () => {
		expect(refusal("#case/statu")).toBe(
			"Record patient has no property statu.",
		);
	});

	it("still reads a value where the test is no condition", () => {
		expect(parseQueryCaseNodeTest("#case/age + 1", bindings())).toMatchObject({
			kind: "arith",
		});
		expect(parseQueryCaseNodeTest("#case/status", bindings())).toMatchObject({
			kind: "term",
		});
		// A condition reader meets a text branch inside if(): the whole
		// if() is a value.
		expect(
			parseQueryCaseNodeTest("if(#case/age > 3, 'a', 'b')", bindings()),
		).toMatchObject({ kind: "if" });
	});

	it("names a mistake inside an if() that is a value", () => {
		expect(refusal("if(#case/statu = 'open', 'a', 'b')")).toBe(
			"Record patient has no property statu.",
		);
	});

	it("names a part a condition needs that is no condition", () => {
		// The test is a condition; its where is not. Reading the whole
		// exists() as a value would answer about exists() instead.
		expect(refusal("exists(children('patient'), 'open')")).toBe(
			"This slot needs a condition, such as #case/age >= 18.",
		);
		expect(
			refusal("#case/age > 3 and exists(children('patient'), #case/age + 1)"),
		).toBe("This slot needs a condition, such as #case/age >= 18.");
	});

	it("names a mistake in a value if() whose branch is text", () => {
		// A text branch makes the if() a value, so the value reader's
		// refusal is the one about the place that went wrong.
		expect(refusal("if(#case/age > 3, 'a', #case/statu)")).toBe(
			"Record patient has no property statu.",
		);
		expect(
			parseQueryCaseNodeTest(
				"if(#case/age > 3, if(#case/age > 9, 'a', 'b'), 'c')",
				bindings(),
			),
		).toMatchObject({ kind: "if" });
	});

	it("still reads a condition", () => {
		expect(
			parseQueryCaseNodeTest("#case/status = 'open'", bindings()),
		).toMatchObject({ kind: "eq" });
	});
});
