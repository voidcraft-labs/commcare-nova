import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { expectAdmittedDoc } from "@/lib/agent/__tests__/admittedFixture";
import {
	caseOperationSchema,
	effectiveCaseTypes,
	MAX_CASE_SCALAR_TEXT_LENGTH,
	materializableCaseTypes,
	orderedCaseOperations,
	planCaseRetype,
	prepareCaseScalarTextValue,
} from "@/lib/domain";
import {
	actingUser,
	literal,
	prop,
	term,
	unowned,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";

const A = testUuid("11111111-1111-4111-8111-111111111111");
const B = testUuid("22222222-2222-4222-8222-222222222222");

describe("case-operation domain vocabulary", () => {
	it("applies the shared scalar control-space trim and UTF-16 length policy", () => {
		expect(
			prepareCaseScalarTextValue("\u0000\u001f Alice  Smith \r\n", "reject"),
		).toEqual({
			ok: true,
			value: "Alice  Smith",
		});
		expect(prepareCaseScalarTextValue(" \t\n\v\f\r ", "reject")).toEqual({
			ok: false,
			value: "",
			reason: "blank",
		});
		expect(
			prepareCaseScalarTextValue(
				"x".repeat(MAX_CASE_SCALAR_TEXT_LENGTH),
				"reject",
			),
		).toMatchObject({ ok: true });
		expect(
			prepareCaseScalarTextValue(
				`  ${"x".repeat(MAX_CASE_SCALAR_TEXT_LENGTH)}  `,
				"reject",
			),
		).toMatchObject({ ok: true });
		expect(
			prepareCaseScalarTextValue(
				"x".repeat(MAX_CASE_SCALAR_TEXT_LENGTH + 1),
				"reject",
			),
		).toMatchObject({ ok: false, reason: "too-long" });
		expect(
			prepareCaseScalarTextValue("\u00a0name\u00a0", "reject"),
		).toMatchObject({ ok: true, value: "\u00a0name\u00a0" });
		expect(
			prepareCaseScalarTextValue(`${"😀".repeat(127)}a`, "reject"),
		).toMatchObject({ ok: true });
		expect(
			prepareCaseScalarTextValue("😀".repeat(128), "reject"),
		).toMatchObject({ ok: false, reason: "too-long" });
		expect(prepareCaseScalarTextValue("\u0000 \u001f", "allow")).toEqual({
			ok: true,
			value: "",
		});
	});

	it("parses typed targets and retains authored create ids", () => {
		const parsed = caseOperationSchema.parse({
			uuid: A,
			id: "create_visit",
			action: "create",
			caseType: "visit",
			target: { kind: "new", idFrom: B },
			name: term(literal("Visit")),
			owner: actingUser(),
			links: [
				{
					identifier: "parent",
					targetType: "patient",
					target: { kind: "op", opUuid: B },
					relationship: "extension",
				},
			],
		});
		expect(parsed.target).toEqual({ kind: "new", idFrom: B });
		expect(parsed.owner).toEqual({ kind: "acting-user" });
		expect(parsed.links?.[0].target).toEqual({ kind: "op", opUuid: B });
		expect(
			caseOperationSchema.parse({
				...parsed,
				uuid: B,
				id: "create_unowned_visit",
				owner: unowned(),
			}).owner,
		).toEqual({ kind: "unowned" });
	});

	it("reads the operations in the order the array holds them", () => {
		const base = {
			id: "op",
			action: "update" as const,
			caseType: "patient",
			target: { kind: "session" as const },
		};
		const stored = [
			{ ...base, uuid: A, id: "first" },
			{ ...base, uuid: B, id: "second" },
		];
		const ordered = orderedCaseOperations({ caseOperations: stored });
		expect(ordered.map((operation) => operation.id)).toEqual([
			"first",
			"second",
		]);
		// A copy, so a caller sorting or splicing the result can't reach into
		// the form it read from.
		ordered.reverse().pop();
		expect(stored).toEqual([
			{ ...base, uuid: A, id: "first" },
			{ ...base, uuid: B, id: "second" },
		]);
	});

	it("includes operation writers in effective and materialized case schemas", () => {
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
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Edit",
							type: "followup",
							fields: [f({ id: "note", kind: "text", label: "Note" })],
						},
					],
				},
			],
		});
		const moduleUuid = built.moduleOrder[0];
		const formUuid = built.formOrder[moduleUuid][0];
		// The form's own case change stays first.
		const doc = editDoc(built, (doc) => {
			doc.forms[formUuid].caseOperations = [
				...(doc.forms[formUuid].caseOperations ?? []),
				{
					uuid: A,
					id: "score_patient",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [{ property: "score", value: term(literal(7)) }],
				},
			];
		});
		expectAdmittedDoc(doc);

		expect(
			effectiveCaseTypes(doc)[0].properties.find(
				(property) => property.name === "score",
			)?.data_type,
		).toBe("int");
		expect(
			materializableCaseTypes(doc)[0].properties.find(
				(property) => property.name === "score",
			)?.data_type,
		).toBe("int");
	});

	it("infers operation writes in the containing form context, not the target type", () => {
		const built = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "score", label: proseText("Score") }],
				},
				{
					name: "visit",
					properties: [
						{ name: "patient_score", label: proseText("Patient score") },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Edit",
							type: "followup",
							fields: [
								f({
									kind: "int",
									id: "score",
									label: proseText("Score"),
									caseWrite: { caseType: "patient", property: "score" },
								}),
							],
						},
					],
				},
			],
		});
		const moduleUuid = built.moduleOrder[0];
		const formUuid = built.formOrder[moduleUuid][0];
		// The form's own case change stays first.
		const doc = editDoc(built, (doc) => {
			doc.forms[formUuid].caseOperations = [
				...(doc.forms[formUuid].caseOperations ?? []),
				{
					uuid: A,
					id: "create_visit",
					action: "create",
					caseType: "visit",
					target: { kind: "new" },
					name: term(literal("Visit")),
					writes: [
						{
							property: "patient_score",
							value: term({
								kind: "prop",
								caseType: "patient",
								property: "score",
							}),
						},
					],
				},
			];
		});
		expectAdmittedDoc(doc);

		expect(
			effectiveCaseTypes(doc)
				.find((caseType) => caseType.name === "visit")
				?.properties.find((property) => property.name === "patient_score")
				?.data_type,
		).toBe("int");
	});

	it("reaches a fixed point when one operation copies another writer-derived property", () => {
		const built = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "score", label: proseText("Score") },
						{ name: "score_copy", label: proseText("Score copy") },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Edit",
							type: "followup",
							fields: [f({ id: "note", kind: "text", label: "Note" })],
						},
					],
				},
			],
		});
		const moduleUuid = built.moduleOrder[0];
		const formUuid = built.formOrder[moduleUuid][0];
		// The form's own case change stays first.
		const doc = editDoc(built, (doc) => {
			doc.forms[formUuid].caseOperations = [
				...(doc.forms[formUuid].caseOperations ?? []),
				{
					uuid: A,
					id: "copy_score",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [
						{
							property: "score_copy",
							value: term({
								kind: "prop",
								caseType: "patient",
								property: "score",
							}),
						},
					],
				},
				{
					uuid: B,
					id: "write_score",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [{ property: "score", value: term(literal(7)) }],
				},
			];
		});
		expectAdmittedDoc(doc);

		const properties = new Map(
			effectiveCaseTypes(doc)[0].properties.map((property) => [
				property.name,
				property.data_type,
			]),
		);
		expect(properties.get("score")).toBe("int");
		expect(properties.get("score_copy")).toBe("int");
	});

	it("keeps a mutual operation-writer copy cycle honestly untyped", () => {
		const built = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "left", label: proseText("Left") },
						{ name: "right", label: proseText("Right") },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Edit",
							type: "followup",
							fields: [f({ id: "note", kind: "text", label: "Note" })],
						},
					],
				},
			],
		});
		const moduleUuid = built.moduleOrder[0];
		const formUuid = built.formOrder[moduleUuid][0];
		// The form's own case change stays first.
		const doc = editDoc(built, (doc) => {
			doc.forms[formUuid].caseOperations = [
				...(doc.forms[formUuid].caseOperations ?? []),
				{
					uuid: testUuid("33333333-3333-4333-8333-333333333333"),
					id: "copy_right_to_left",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [
						{
							property: "left",
							value: term(prop("patient", "right")),
						},
					],
				},
				{
					uuid: testUuid("44444444-4444-4444-8444-444444444444"),
					id: "copy_left_to_right",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [
						{
							property: "right",
							value: term(prop("patient", "left")),
						},
					],
				},
			];
		});
		expectAdmittedDoc(doc);

		const properties = new Map(
			effectiveCaseTypes(doc)
				.find((caseType) => caseType.name === "patient")
				?.properties.map((property) => [property.name, property.data_type]),
		);
		expect([...properties.keys()]).toEqual(
			expect.arrayContaining(["left", "right"]),
		);
		expect(properties.get("left")).toBeUndefined();
		expect(properties.get("right")).toBeUndefined();
	});
});

describe("case retype planning", () => {
	it("preserves conversion and parking gates after catalog rules retire", () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "lead",
					properties: [
						{ name: "shared", label: proseText("Shared"), data_type: "text" },
						{ name: "legacy", label: proseText("Legacy"), data_type: "text" },
						{
							name: "case_name",
							label: proseText("Legacy declared case name"),
						},
					],
				},
				{
					name: "client",
					properties: [
						{ name: "shared", label: proseText("Shared"), data_type: "int" },
						{
							name: "enrolled",
							label: proseText("Enrolled"),
						},
					],
				},
			],
		});

		const blocked = planCaseRetype(doc, "lead", "client");
		expect(blocked.retained).toEqual(["shared"]);
		expect(blocked.conversions).toEqual([]);
		expect(blocked.parked).toEqual(["legacy"]);
		expect(blocked.parked).not.toContain("case_name");
		expect(blocked.reviewRequired).toBe(true);
		expect(blocked.safe).toBe(true);
		expect(blocked.wirePortable).toBe(false);

		const sameSchema = planCaseRetype(doc, "lead", "lead");
		expect(sameSchema.retained).toEqual(["shared", "legacy"]);
		expect(sameSchema.retained).not.toContain("case_name");
		expect(sameSchema.wirePortable).toBe(true);
		for (const [from, to] of [
			["missing", "client"],
			["lead", "missing"],
			["missing", "missing"],
		]) {
			expect(planCaseRetype(doc, from, to)).toMatchObject({
				safe: false,
				wirePortable: false,
			});
		}
	});
});
