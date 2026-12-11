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
import { readingAppStrings } from "@/lib/deployment/reading/appStrings";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, CasePropertyDataType } from "@/lib/domain";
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
	it.each([
		["a read of a whole-number property", "int", "#patient/weight"],
		["the whole part of a decimal property", "decimal", "int(#patient/weight)"],
		["a property nothing types", undefined, "#patient/weight"],
		["a read of a declared decimal property", "decimal", "#patient/weight"],
		["a decimal calculation", undefined, "1 div 2"],
	] as const)("admits %s for the question's cast", (_what, weight, value) => {
		expect(codes(doc({ weight, visit: [count(value)] }))).toEqual([]);
	});

	it.each(["#patient/weight", "1 div 2"])(
		"keeps the HQ starting value %s and its independent wording",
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
				{
					root: {
						translations: {
							en: { en: "English", "forms.m0f1": "Visit the household" },
						},
					},
				},
			);
			const reading = readHqApp(
				await inputFor(body, {
					appStrings: readingAppStrings(LOOKUP_CONTEXT_UNAVAILABLE),
				}),
			);
			if (reading.kind !== "read")
				throw new Error(JSON.stringify(reading.findings));
			const retained = reading.draft.doc;
			expect(JSON.stringify(retained.localization)).toContain(
				"Visit the household",
			);
			const saved = Object.values(retained.fields).find(
				({ id }) => id === "count",
			);
			if (saved?.kind !== "int" || !saved.default_value)
				throw new Error("Expected the saved starting value.");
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
			const defaultAction = /<setvalue[^>]*ref="\/data\/count"[^>]*>/u;
			expect(before?.match(defaultAction)?.[0]).toBeDefined();
			expect(after?.match(defaultAction)?.[0]).toBe(
				before?.match(defaultAction)?.[0],
			);
		},
	);
});
