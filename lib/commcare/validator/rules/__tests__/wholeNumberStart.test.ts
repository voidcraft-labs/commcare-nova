// A whole-number question never starts on a decimal number, which
// `IntegerData.cast` can't read as the form opens. The plausible failures: a
// decimal starting value admitted because the default slot checks no type, a
// property made decimal by a writer in another form left unseen, and a
// starting value that only names the property refused where it holds whole
// numbers.

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	type FieldSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import { expandDoc } from "@/lib/commcare/expander";
import { readHqApp } from "@/lib/commcare/reader";
import {
	exportedBody,
	inputFor,
} from "@/lib/commcare/reader/__tests__/novaExport";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import type { BlueprintDoc, CasePropertyDataType } from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression";
import { runValidation } from "../../runner";

const COUNT = testUuid("whole-start-count");

function doc(args: {
	readonly weight?: CasePropertyDataType;
	readonly register?: FieldSpec[];
	readonly visit: FieldSpec[];
}): BlueprintDoc {
	return buildDoc({
		appName: "Whole numbers",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{
						name: "weight",
						label: "Weight",
						...(args.weight !== undefined && { data_type: args.weight }),
					},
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
						name: "Register",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "name",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
							...(args.register ?? []),
						],
					},
					{ name: "Visit", type: "followup", fields: args.visit },
				],
			},
		],
	});
}

const count = (defaultValue: string, saves = false) =>
	f({
		uuid: COUNT,
		kind: "int",
		id: "count",
		default_value: defaultValue,
		...(saves && { caseWrite: { caseType: "patient", property: "weight" } }),
	});
const codes = (built: BlueprintDoc) =>
	runValidation(built, LOOKUP_CONTEXT_UNAVAILABLE).map((error) => error.code);

describe("a whole-number question's starting value", () => {
	it("refuses a read of a declared decimal property, naming it", () => {
		const errors = runValidation(
			doc({ weight: "decimal", visit: [count("#patient/weight", true)] }),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(errors).toEqual([
			expect.objectContaining({
				code: "WHOLE_NUMBER_STARTS_ON_DECIMAL",
				location: expect.objectContaining({
					fieldUuid: COUNT,
					field: "default_value",
				}),
				details: { caseType: "patient", property: "weight" },
			}),
		]);
		expect(errors[0]?.message).toBe(
			'Question "count" in "Visit" starts on "weight" from the case, which holds decimal numbers, and CommCare stops a form when a whole-number question opens on a decimal number. You can make "count" a decimal question, or start it on the whole part, int(#patient/weight).',
		);
		expect(errors[0] && userFacingError(errors[0])).toBe(
			`"count" starts on the case's "weight", which holds decimal numbers, and the form would stop when a whole-number question opens on one. You can make it a decimal question, or start it on the whole part with int(...).`,
		);
	});

	// An integer writer beside a decimal one agrees on decimal, so a decimal
	// question in another form makes the property hold decimals.
	it("refuses a read of a property a decimal question in another form writes", () => {
		const decimalWriter = f({
			kind: "decimal",
			id: "weight",
			caseWrite: { caseType: "patient", property: "weight" },
		});
		expect(
			codes(
				doc({
					register: [decimalWriter],
					visit: [count("#patient/weight", true)],
				}),
			),
		).toEqual(["WHOLE_NUMBER_STARTS_ON_DECIMAL"]);
	});

	it.each([
		["a read of a whole-number property", "int", "#patient/weight"],
		["the whole part of a decimal property", "decimal", "int(#patient/weight)"],
		["a property nothing types", undefined, "#patient/weight"],
	] as const)("admits %s", (_what, weight, value) => {
		expect(codes(doc({ weight, visit: [count(value)] }))).toEqual([]);
	});

	it("refuses a decimal calculation, naming no property", () => {
		const errors = runValidation(
			doc({ visit: [count("1 div 2")] }),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(errors.map((error) => [error.code, error.details])).toEqual([
			["WHOLE_NUMBER_STARTS_ON_DECIMAL", {}],
		]);
	});

	it.each(["#patient/weight", "1 div 2"])(
		"keeps a saved starting value %s through an unrelated edit",
		async (source) => {
			const body = exportedBody(
				doc({
					register: [
						f({
							kind: "decimal",
							id: "weight",
							caseWrite: { caseType: "patient", property: "weight" },
						}),
					],
					visit: [count(source, true)],
				}),
			);
			const reading = readHqApp(await inputFor(body));
			if (reading.kind !== "read")
				throw new Error(JSON.stringify(reading.findings));
			const retained = reading.draft.doc;
			const saved = Object.values(retained.fields).find(
				({ id }) => id === "count",
			);
			if (saved?.kind !== "int" || !saved.default_value)
				throw new Error("Expected the saved starting value.");
			expect(saved.heldStartingValue).toBe(true);
			expect(codes(retained)).toEqual([]);
			const edit = mutationCommitVerdict(
				retained,
				[
					{
						kind: "updateField",
						uuid: saved.uuid,
						targetKind: "int",
						patch: {
							label: { parts: [{ kind: "text", text: "Whole count" }] },
						},
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
			expect(edit.nextDoc.fields[saved.uuid]).toMatchObject({
				heldStartingValue: true,
				default_value: saved.default_value,
			});
			const output = expandDoc(edit.nextDoc);
			const before = Object.values(
				body._attachments as Record<string, string>,
			).find((xml) => xml.includes('ref="/data/count"'));
			const after = Object.values(output._attachments).find(
				(xml): xml is string =>
					typeof xml === "string" && xml.includes('ref="/data/count"'),
			);
			expect(
				before?.match(/<setvalue[^>]*ref="\/data\/count"[^>]*>/u)?.[0],
			).toBeDefined();
			expect(
				after?.match(/<setvalue[^>]*ref="\/data\/count"[^>]*>/u)?.[0],
			).toBe(before?.match(/<setvalue[^>]*ref="\/data\/count"[^>]*>/u)?.[0]);
			const replace = mutationCommitVerdict(
				retained,
				[
					{
						kind: "updateField",
						uuid: saved.uuid,
						targetKind: "int",
						patch: { default_value: term(literal(2.5)) },
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(replace.ok).toBe(false);
			if (!replace.ok)
				expect(replace.findings.map((finding) => finding.code)).toEqual([
					"WHOLE_NUMBER_STARTS_ON_DECIMAL",
				]);

			const clear = mutationCommitVerdict(
				retained,
				[
					{
						kind: "updateField",
						uuid: saved.uuid,
						targetKind: "int",
						patch: { default_value: null },
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!clear.ok) throw new Error(JSON.stringify(clear.findings));
			expect(clear.nextDoc.fields[saved.uuid]).not.toHaveProperty(
				"heldStartingValue",
			);
			const returned = mutationCommitVerdict(
				clear.nextDoc,
				diffDocsToMutations(clear.nextDoc, retained),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!returned.ok) throw new Error(JSON.stringify(returned.findings));
			expect(returned.nextDoc.fields[saved.uuid]).toMatchObject({
				heldStartingValue: true,
				default_value: saved.default_value,
			});
		},
	);
});
