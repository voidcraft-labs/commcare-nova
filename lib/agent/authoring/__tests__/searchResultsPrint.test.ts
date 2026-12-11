// lib/agent/authoring/__tests__/searchResultsPrint.test.ts
//
// A filter inside `search-results(...)` prints through a scope whose own
// references read as `record-property(...)`. The scope a caller passes is a
// class instance (`AuthoringScope`) with its methods on the prototype, so the
// derived scope must keep calling them: an object spread dropped every method
// and any filter that named a relation, a table or a choice threw.

import { describe, expect, it } from "vitest";
import { proseText } from "@/lib/domain";
import {
	count,
	type Expression,
	gt,
	literal,
	matchAll,
	recordQueryContext,
	term,
} from "@/lib/domain/expression";
import type { Term } from "@/lib/domain/expression/types";
import { type QueryPrintContext, queryPrinter } from "../printQueryExpression";

class PrintScope implements QueryPrintContext {
	readonly typeContext = recordQueryContext({
		knownInputs: [],
		currentCaseType: "patient",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "status", data_type: "text", label: proseText("Status") },
				],
			},
			{ name: "visit", properties: [] },
		],
	});
	forRelation() {
		return this;
	}
	forDeviceRecords() {
		return this;
	}
	forTable() {
		return this;
	}
	forRows() {
		return this;
	}
	reference(value: Term) {
		return value.kind === "prop" ? `#case/${value.property}` : undefined;
	}
	choiceValues() {
		return undefined;
	}
	name(_kind: string, id: string) {
		return id;
	}
}

describe("printing a Search results collection", () => {
	it("keeps the scope's methods for a filter that counts related records", () => {
		const results: Expression = {
			kind: "cases",
			source: "search-results",
			where: [
				gt(
					count(
						{ kind: "subcase", identifier: "parent", ofCaseType: "visit" },
						matchAll(),
					),
					term(literal(0)),
				),
				gt(
					{ kind: "prop", caseType: "patient", property: "status" },
					term(literal("")),
				),
			],
		};
		const printed = queryPrinter(new PrintScope()).value(count(results));
		expect(printed).toContain("search-results(");
		expect(printed).toContain("record-property('status'");
	});
});
