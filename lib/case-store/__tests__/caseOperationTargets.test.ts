import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import {
	buildCaseTypeMap,
	validateCaseOperationTargetDescriptor,
	validateResolvedCaseOperationTypeSequence,
} from "@/lib/case-store";
import { literal, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";

describe("case-operation runtime target descriptors", () => {
	const expected = {
		projectId: "project-a",
		snapshotCaseType: "patient",
	};

	it("accepts only an exact tenant-bound type descriptor", () => {
		expect(
			validateCaseOperationTargetDescriptor(
				{ caseId: "case-1" },
				{ caseId: "case-1", caseType: "patient", projectId: "project-a" },
				expected,
			),
		).toEqual({
			ok: true,
			descriptor: {
				caseId: "case-1",
				caseType: "patient",
				projectId: "project-a",
			},
		});
	});

	it("collapses malformed and foreign-tenant ids to one opaque verdict", () => {
		for (const [request, resolved] of [
			[
				{ caseId: "case-1" },
				{ caseId: "case-1", caseType: "visit", projectId: "project-b" },
			],
			[
				{ caseId: "case-1" },
				{ caseId: "case-2", caseType: "patient", projectId: "project-a" },
			],
			[{ caseId: "" }, null],
			[{ caseId: "case-1" }, null],
		]) {
			expect(
				validateCaseOperationTargetDescriptor(request, resolved, expected),
			).toEqual({ ok: false, reason: "not-found-or-out-of-scope" });
		}
	});

	it("never treats a client-asserted tenant/type descriptor as authority", () => {
		expect(
			validateCaseOperationTargetDescriptor(
				{
					caseId: "case-1",
					caseType: "patient",
					projectId: "project-a",
				},
				{ caseId: "case-1", caseType: "patient", projectId: "project-a" },
				expected,
			),
		).toEqual({ ok: false, reason: "not-found-or-out-of-scope" });
	});

	it("distinguishes a type mismatch only after tenant authorization", () => {
		expect(
			validateCaseOperationTargetDescriptor(
				{ caseId: "case-1" },
				{ caseId: "case-1", caseType: "visit", projectId: "project-a" },
				expected,
			),
		).toEqual({ ok: false, reason: "case-type-mismatch" });
	});

	it("accepts a retyped target and links using its rolling type", () => {
		expect(
			validateResolvedCaseOperationTypeSequence([
				{
					operationUuid: "promote",
					action: "update",
					target: { caseId: "patient-1", snapshotCaseType: "patient" },
					expectedCaseType: "patient",
					resultCaseType: "visit",
				},
				{
					operationUuid: "update-promoted",
					action: "update",
					target: { caseId: "patient-1", snapshotCaseType: "patient" },
					expectedCaseType: "visit",
				},
				{
					operationUuid: "link-promoted",
					action: "create",
					target: { caseId: "new-patient" },
					expectedCaseType: "patient",
					links: [
						{
							slot: "related",
							target: { caseId: "patient-1", snapshotCaseType: "patient" },
							expectedCaseType: "visit",
						},
					],
				},
			]),
		).toEqual({ ok: true });
	});

	it("folds resolved ids so runtime aliases cannot bypass a prior retype", () => {
		expect(
			validateResolvedCaseOperationTypeSequence([
				{
					operationUuid: "promote",
					action: "update",
					target: { caseId: "same-case", snapshotCaseType: "patient" },
					expectedCaseType: "patient",
					resultCaseType: "visit",
				},
				{
					operationUuid: "stale-expression-alias",
					action: "update",
					target: { caseId: "same-case", snapshotCaseType: "patient" },
					expectedCaseType: "patient",
				},
			]),
		).toEqual({
			ok: false,
			reason: "rolling-case-type-mismatch",
			operationUuid: "stale-expression-alias",
			slot: "target",
			expectedCaseType: "patient",
			actualCaseType: "visit",
		});
	});

	it("checks link aliases before installing the operation result type", () => {
		expect(
			validateResolvedCaseOperationTypeSequence([
				{
					operationUuid: "promote",
					action: "update",
					target: { caseId: "patient-1", snapshotCaseType: "patient" },
					expectedCaseType: "patient",
					resultCaseType: "visit",
				},
				{
					operationUuid: "link-stale-alias",
					action: "update",
					target: { caseId: "patient-2", snapshotCaseType: "patient" },
					expectedCaseType: "patient",
					links: [
						{
							slot: "related",
							target: {
								caseId: "patient-1",
								snapshotCaseType: "patient",
							},
							expectedCaseType: "patient",
						},
					],
				},
			]),
		).toMatchObject({
			ok: false,
			reason: "rolling-case-type-mismatch",
			operationUuid: "link-stale-alias",
			slot: "link:related",
			actualCaseType: "visit",
		});
	});

	it("rejects a runtime expression link that resolves back to the operation case", () => {
		expect(
			validateResolvedCaseOperationTypeSequence([
				{
					operationUuid: "dynamic-self-link",
					action: "update",
					target: {
						caseId: "same-resolved-case",
						snapshotCaseType: "patient",
					},
					expectedCaseType: "patient",
					resultCaseType: "visit",
					links: [
						{
							slot: "runtime_expression_alias",
							target: {
								caseId: "same-resolved-case",
								snapshotCaseType: "patient",
							},
							expectedCaseType: "patient",
						},
					],
				},
			]),
		).toEqual({
			ok: false,
			reason: "case-link-target-is-self",
			operationUuid: "dynamic-self-link",
			slot: "link:runtime_expression_alias",
			caseId: "same-resolved-case",
		});
	});

	it("closes a resolved case by ID without replacing its rolling type", () => {
		const close = {
			operationUuid: "close-created-case",
			action: "close" as const,
			target: { caseId: "new-case" },
			expectedCaseType: "",
			targetById: true as const,
		};
		for (const result of ["outreach", "household"]) {
			expect(
				validateResolvedCaseOperationTypeSequence([
					{
						operationUuid: "create-case",
						action: "create",
						target: { caseId: "new-case" },
						expectedCaseType: result,
					},
					close,
					{
						operationUuid: "later-write",
						action: "update",
						target: { caseId: "new-case" },
						expectedCaseType: result,
					},
				]),
			).toEqual({ ok: true });
		}
		expect(validateResolvedCaseOperationTypeSequence([close])).toMatchObject({
			ok: false,
			reason: "rolling-case-type-mismatch",
			actualCaseType: "missing",
		});
	});

	it("keeps deterministic authored-key identities type-stable", () => {
		const step = {
			operationUuid: "retype-keyed",
			action: "update" as const,
			target: {
				caseId: "nova-case-v1:9ac52723-445f-54a7-8c1b-7e90c985637b:key",
				snapshotCaseType: "patient",
			},
			expectedCaseType: "patient",
		};
		for (const resultCaseType of ["patient", "visit"]) {
			expect(
				validateResolvedCaseOperationTypeSequence([
					{ ...step, resultCaseType, protectsAuthoredKey: true },
				]),
			).toMatchObject({
				ok: false,
				reason: "authored-key-identity-is-type-stable",
			});
			expect(
				validateResolvedCaseOperationTypeSequence([
					{ ...step, resultCaseType },
				]),
			).toEqual({ ok: true });
		}
	});
});

describe("case-operation schema materialization", () => {
	it("feeds operation-writer types into the case-store schema map", () => {
		const built = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "score", label: proseText("Score") }],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [{ name: "Edit", type: "followup" }],
				},
			],
		});
		const moduleUuid = built.moduleOrder[0];
		const formUuid = built.formOrder[moduleUuid][0];
		const doc = editDoc(built, (doc) => {
			doc.forms[formUuid].caseOperations = [
				{
					uuid: testUuid("11111111-1111-4111-8111-111111111111"),
					id: "score_patient",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [{ property: "score", value: term(literal(7)) }],
				},
			];
		});

		expect(
			buildCaseTypeMap(doc)
				.get("patient")
				?.properties.find((property) => property.name === "score")?.data_type,
		).toBe("int");
	});
});
