// HQ's form builder reads a Save to Case block by name: it searches the
// block's `<case>` at any depth for `create` and `close` (Vellum
// `src/saveToCase.js::parseDataNode`), so a connection or a written property
// of either name would change the case action on the builder's next save.
// These tests hold Nova's gate over the lane's `case-operation-link`
// document, the one whose case change carries a connection.

import { describe, expect, it } from "vitest";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type {
	BlueprintDoc,
	BlueprintDocShape,
	CaseOperation,
} from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression";
import { caseOperationFixture } from "./caseOperationFixture";

function linkDocument(): { doc: BlueprintDoc; operation: CaseOperation } {
	const doc = caseOperationFixture("link");
	const operation = Object.values(doc.forms)
		.flatMap((form) => form.caseOperations ?? [])
		.find((candidate) => (candidate.links ?? []).length > 0);
	if (operation === undefined) throw new Error("Missing the linked change");
	return { doc, operation };
}

/** `doc` with `edit` applied to its case change `operation`. */
function editOperation(
	doc: BlueprintDoc,
	operation: CaseOperation,
	edit: (operation: CaseOperation, doc: BlueprintDocShape) => void,
): BlueprintDoc {
	return editDoc(doc, (doc) => {
		const draft = Object.values(doc.forms)
			.flatMap((form) => form.caseOperations ?? [])
			.find((candidate) => candidate.uuid === operation.uuid);
		if (draft === undefined) throw new Error("Missing the linked change");
		edit(draft, doc);
	});
}

describe("names HQ's form builder reads as a case action", () => {
	it("admits the document as it stands", () => {
		expect(
			runValidation(linkDocument().doc, LOOKUP_CONTEXT_UNAVAILABLE),
		).toEqual([]);
	});

	it.each([
		["close", "closing the case"],
		["create", "starting a new case"],
	])("refuses a connection named %s, offering q_%s", (identifier, action) => {
		const { doc: linked, operation } = linkDocument();
		const rename = (name: string) => (operation: CaseOperation) => {
			const link = operation.links?.[0];
			if (link === undefined) throw new Error("Missing the connection");
			link.identifier = name;
		};
		const doc = editOperation(linked, operation, rename(identifier));
		const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
		expect(findings.map((finding) => finding.code)).toEqual([
			"CASE_OPERATION_LINK_INVALID",
		]);
		expect(findings[0]?.details).toMatchObject({
			linkIdentifier: identifier,
			problem: "reads_as_case_action",
			suggestedId: `q_${identifier}`,
		});
		expect(findings[0]?.message).toContain(
			`"${identifier}" is a name CommCare HQ's form builder reads as ${action}. "q_${identifier}" is free here.`,
		);
		const renamed = editOperation(doc, operation, rename(`q_${identifier}`));
		expect(runValidation(renamed, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	it("refuses a case change that writes a property named close", () => {
		const { doc: linked, operation } = linkDocument();
		const patient = linked.caseTypes?.find((type) => type.name === "patient");
		const nickname = patient?.properties.find(
			(property) => property.name === "nickname",
		);
		if (patient === undefined || nickname === undefined)
			throw new Error("Missing the patient catalog");
		const doc = editOperation(linked, operation, (operation, doc) => {
			doc.caseTypes
				?.find((type) => type.name === "patient")
				?.properties.push({ ...nickname, name: "close" });
			operation.writes = [
				...(operation.writes ?? []),
				{ property: "close", value: term(literal("closed")) },
			];
		});
		const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
		expect(findings.map((finding) => finding.code)).toEqual([
			"CASE_PROPERTY_NAME_FORM_BUILDER_CANNOT_KEEP",
		]);
		expect(findings[0]?.details).toMatchObject({
			property: "close",
			problem: "closes_case",
		});
	});
});
