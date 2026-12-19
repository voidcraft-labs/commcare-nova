// lib/agent/tools/case-operations/__tests__/readOnlyOperationPaths.test.ts
//
// getCaseOperations hands a model each change to edit and send back to
// updateCaseOperation, whose input is strict. A part the input has no place
// for (a create's type choice brought in from CommCare HQ, a write's native
// spelling) must be named apart from the change, or the change the read gave
// is refused when sent back unchanged.

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import type { CaseOperation } from "@/lib/domain";
import { eq, literal, prop, term } from "@/lib/domain/expression/builders";
import {
	caseOperationUpdateInputSchema,
	type OperationPath,
	readOnlyOperationPaths,
} from "../shared";

const FIELD = testUuid("field-read-only");

function without(
	operation: CaseOperation,
	paths: readonly OperationPath[],
): Record<string, unknown> {
	const {
		uuid: _uuid,
		placement: _placement,
		...body
	} = structuredClone(operation) as CaseOperation & Record<string, unknown>;
	for (const path of paths) {
		let holder: unknown = body;
		for (const step of path.slice(0, -1))
			holder = (holder as Record<string | number, unknown>)[step];
		delete (holder as Record<string | number, unknown>)[path.at(-1) ?? ""];
	}
	return body;
}

const create: CaseOperation = {
	uuid: testUuid("create-read-only"),
	id: "visit",
	action: "create",
	caseType: "visit",
	target: { kind: "new" },
	name: term(literal("Visit")),
	keepNameText: true,
	typeChoice: {
		condition: eq(prop("visit", "status"), term(literal("open"))),
		otherwise: "followup",
	},
	typeCalculation: {
		kind: "concat",
		parts: [term(literal("vis")), term(literal("it"))],
	} as never,
	guardTypeExpressions: [{ guard: "type", value: term(literal("visit")) }],
	ownerAfterCreate: {
		value: term(literal("owner")),
		nativeUpdate: { position: 0 },
	},
	writes: [
		{
			property: "note",
			value: term(literal("x")),
			nativeScalar: "raw",
			requiresPresentAnswer: true,
		},
	],
	links: [
		{
			identifier: "parent",
			targetType: "patient",
			target: { kind: "expression", expr: term(literal("id")) },
			relationship: "child",
			relationshipQuestion: FIELD,
			keepTargetId: true,
		},
		{
			identifier: "previous",
			targetType: "",
			target: null,
			relationship: "extension",
			nativeIndex: "empty",
		},
		{
			identifier: "contact",
			targetType: "patient",
			target: { kind: "expression", expr: term(literal("contact-id")) },
			relationship: "child",
			nativeIndex: "lookup",
		},
		{
			identifier: "source",
			targetType: "",
			target: { kind: "expression", expr: term(literal("source-id")) },
			relationship: "child",
			nativeIndex: { lookupType: "patient" },
		},
	],
};

const own: CaseOperation = {
	uuid: testUuid("own-read-only"),
	id: "patient",
	action: "own",
	writes: [
		{ property: "note", value: term(literal("y")), untypedAnswer: true },
	],
};

describe("readOnlyOperationPaths", () => {
	it("names every part of a change updateCaseOperation has no place for", () => {
		expect(readOnlyOperationPaths(create)).toEqual(
			expect.arrayContaining([
				["keepNameText"],
				["typeChoice"],
				["typeCalculation"],
				["guardTypeExpressions"],
				["ownerAfterCreate", "nativeUpdate"],
				["writes", 0, "nativeScalar"],
				["writes", 0, "requiresPresentAnswer"],
				["links", 0, "keepTargetId"],
				["links", 1, "nativeIndex"],
				["links", 2, "nativeIndex"],
				["links", 3, "nativeIndex"],
			]),
		);
		expect(readOnlyOperationPaths(create)).not.toContainEqual([
			"links",
			0,
			"relationshipQuestion",
		]);
	});

	it("leaves a change that updateCaseOperation's input accepts", () => {
		for (const operation of [create, own]) {
			const sent = without(operation, readOnlyOperationPaths(operation));
			const parsed = caseOperationUpdateInputSchema.safeParse(sent);
			expect(
				parsed.success ? [] : parsed.error.issues.map((issue) => issue.code),
				operation.id,
			).not.toContain("unrecognized_keys");
		}
	});

	it("is what refused the change before", () => {
		const parsed = caseOperationUpdateInputSchema.safeParse(
			without(create, []),
		);
		expect(parsed.success).toBe(false);
	});
});
