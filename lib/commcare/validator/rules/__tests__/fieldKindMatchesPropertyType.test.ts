import { freeze } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc, type FieldSpec, f } from "@/lib/__tests__/docHelpers";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	blueprintDocSchema,
	type CasePropertyDataType,
	effectiveCaseTypes,
	fieldCaseWriteViews,
} from "@/lib/domain";
import { proseText } from "@/lib/domain/prose";
import { settledCopyOf } from "@/lib/domain/settled";
import {
	admittedCaseListDoc,
	findings,
} from "../case-list/__tests__/caseListRuleFixture";

const mismatch = "FIELD_KIND_PROPERTY_TYPE_MISMATCH";
const disagree = "FIELD_KIND_WRITERS_DISAGREE";
/** `doc`, assembled here and written no more, settled and held to the schema. */
function checked(doc: BlueprintDocShape): BlueprintDoc {
	const settled = settledCopyOf(freeze(doc, true));
	blueprintDocSchema.parse(toPersistableDoc(settled));
	return settled;
}

describe("case writer type admission", () => {
	it.each([
		{ kind: "text", type: "text" },
		{ kind: "barcode", type: "text" },
		{ kind: "secret", type: "text" },
		{ kind: "single_select", type: "single_select" },
		{ kind: "multi_select", type: "multi_select" },
		{ kind: "int", type: "int" },
		{ kind: "decimal", type: "decimal" },
		{ kind: "date", type: "date" },
		{ kind: "datetime", type: "datetime" },
		{ kind: "time", type: "time" },
		{ kind: "geopoint", type: "geopoint" },
	] satisfies { kind: FieldSpec["kind"]; type: CasePropertyDataType }[])(
		"$kind writer fits its own $type catalog type and not a location",
		({ kind, type }) => {
			const base = admittedCaseListDoc({
				fields: [
					f({
						kind,
						id: "value",
						label: "Value",
						...(kind === "single_select" || kind === "multi_select"
							? {
									options: [
										{ value: "a", label: "A" },
										{ value: "b", label: "B" },
									],
								}
							: {}),
						caseWrite: { caseType: "patient", property: "value" },
					}),
				],
			});
			for (const declared of [
				type,
				type === "geopoint" ? "int" : "geopoint",
			] satisfies CasePropertyDataType[]) {
				const doc = checked({
					...base,
					caseTypes: [
						{
							name: "patient",
							properties: [
								{
									name: "value",
									label: proseText("Value"),
									data_type: declared,
								},
							],
						},
					],
				});
				const errors = findings(doc);
				expect(errors.map((error) => error.code)).toEqual(
					declared === type ? [] : [mismatch],
				);
				if (errors.length) {
					expect(errors[0].details).toMatchObject({
						expectedDataType: type,
						declaredDataType: declared,
						property: "value",
					});
					// The kind is named as a word, so no article has to fit it.
					expect(errors[0].message).toContain(
						`Field "value" in "Register" is of kind "${kind}" and saves to case property "value"`,
					);
				}
			}
		},
	);
	// A declared type holds an integer as a decimal and a choice as text,
	// which its readers read back; free text saved to a declared choice
	// property would reach a choice question that starts on it with a value
	// it may not offer.
	it.each([
		{ kind: "int", declared: "decimal", fits: true },
		{ kind: "single_select", declared: "text", fits: true },
		{ kind: "text", declared: "single_select", fits: false },
		{ kind: "barcode", declared: "single_select", fits: false },
		{ kind: "decimal", declared: "int", fits: false },
		{ kind: "multi_select", declared: "text", fits: false },
		{ kind: "text", declared: "multi_select", fits: false },
		// One choice is a list of choices holding it alone.
		{ kind: "single_select", declared: "multi_select", fits: true },
		{ kind: "date", declared: "datetime", fits: false },
		// A date and time saved straight to a day keeps its day, as Core
		// wraps it (`Recalculate.wrapData`); its text is no text a device
		// keeps as it is.
		{ kind: "datetime", declared: "date", fits: true },
		{ kind: "datetime", declared: "text", fits: false },
		{ kind: "int", declared: "text", fits: false },
	] satisfies {
		kind: FieldSpec["kind"];
		declared: CasePropertyDataType;
		fits: boolean;
	}[])(
		"a $kind writer into a declared $declared property fits: $fits",
		({ kind, declared, fits }) => {
			const base = admittedCaseListDoc({
				fields: [
					f({
						kind,
						id: "value",
						label: "Value",
						...(kind === "single_select" || kind === "multi_select"
							? {
									options: [
										{ value: "a", label: "A" },
										{ value: "b", label: "B" },
									],
								}
							: {}),
						caseWrite: { caseType: "patient", property: "value" },
					}),
				],
			});
			const doc = checked({
				...base,
				caseTypes: [
					{
						name: "patient",
						properties: [
							{ name: "value", label: proseText("Value"), data_type: declared },
						],
					},
				],
			});
			expect(findings(doc).map((error) => error.code)).toEqual(
				fits ? [] : [mismatch],
			);
		},
	);
	it.each(["case_name", "external_id"])(
		"keeps implicit %s text-shaped",
		(property) => {
			const base = admittedCaseListDoc({
				fields:
					property === "external_id"
						? [
								f({
									kind: "text",
									id: "code",
									label: "Code",
									caseWrite: { caseType: "patient", property },
								}),
							]
						: [],
			});
			const writer = Object.values(base.fields).find((field) =>
				fieldCaseWriteViews(base, field.uuid).some(
					(view) => view.property === property,
				),
			);
			if (writer?.kind !== "text") throw new Error("Missing writer");
			const candidate = checked({
				...base,
				fields: {
					...base.fields,
					[writer.uuid]: {
						...writer,
						androidApp: undefined,
						kind: "int" as const,
					},
				},
			});
			// The create name must still be text. A Basic registration
			// copies the external ID from an untyped update leaf, just
			// like a follow-up. Save to Case retains the assignment check.
			expect(findings(candidate).map((error) => error.code)).toEqual(
				property === "external_id" ? [] : [mismatch],
			);
			const block = editDoc(candidate, (draft) => {
				const form = draft.forms[draft.formOrder[draft.moduleOrder[0]][0]];
				const own = form.caseOperations?.find(({ action }) => action === "own");
				if (!own) throw new Error("Expected a registration.");
				own.placement = { kind: "save-to-case", path: ["registration"] };
			});
			expect(findings(checked(block)).map((error) => error.code)).toContain(
				mismatch,
			);
		},
	);
	// Writers agree on the one of their types that holds every other: an
	// integer and a decimal on decimal, a choice and text on text, one choice
	// and several on several. Other writers share the text CommCare
	// submits.
	it.each([
		{ first: "int", second: "decimal", agreed: "decimal" },
		{ first: "single_select", second: "text", agreed: "text" },
		{ first: "int", second: "text", agreed: "text" },
		{ first: "date", second: "text", agreed: "text" },
		{ first: "geopoint", second: "text", agreed: "text" },
		{ first: "int", second: "time", agreed: "text" },
		{ first: "datetime", second: "text", agreed: "text" },
		{ first: "multi_select", second: "text", agreed: "text" },
		{ first: "single_select", second: "multi_select", agreed: "multi_select" },
	] satisfies {
		first: FieldSpec["kind"];
		second: FieldSpec["kind"];
		agreed: CasePropertyDataType | undefined;
	}[])(
		"a $first writer and a $second writer in another form agree on $agreed",
		({
			first,
			second,
			agreed,
		}: {
			first: FieldSpec["kind"];
			second: FieldSpec["kind"];
			agreed: CasePropertyDataType | undefined;
		}) => {
			const spec = (id: string, kind: FieldSpec["kind"]) =>
				f({
					kind,
					id,
					label: "Weight",
					...(kind === "single_select" || kind === "multi_select"
						? {
								options: [
									{ value: "a", label: "A" },
									{ value: "b", label: "B" },
								],
							}
						: {}),
					caseWrite: { caseType: "patient", property: "weight" },
				});
			// Admitted with both writers of the first kind, then the later one
			// takes the second kind.
			const base = admittedCaseListDoc({
				fields: [spec("initial", first)],
				additionalForms: [
					{
						name: "Followup",
						type: "followup",
						fields: [spec("updated", first)],
					},
				],
			});
			const later = Object.values(base.fields).find(
				(field) => field.id === "updated",
			);
			if (later === undefined) throw new Error("Missing later writer");
			// A choice's source stays with a choice kind, and leaves any other.
			const { optionsSource, ...plain } = later as typeof later & {
				optionsSource?: unknown;
			};
			const doc = checked({
				...base,
				fields: {
					...base.fields,
					[later.uuid]: {
						...plain,
						kind: second,
						...(second === "single_select" || second === "multi_select"
							? { optionsSource }
							: {}),
					} as typeof later,
				},
			});
			const writers = Object.values(doc.fields).filter((field) =>
				fieldCaseWriteViews(doc, field.uuid).some(
					(view) => view.property === "weight",
				),
			);
			expect(writers.map((writer) => writer.kind).sort()).toEqual(
				[first, second].sort(),
			);
			expect(
				findings(doc).map((error) => ({
					code: error.code,
					uuid: error.location.fieldUuid,
				})),
			).toEqual(
				agreed === undefined
					? writers.map((writer) => ({ code: disagree, uuid: writer.uuid }))
					: [],
			);
			expect(
				effectiveCaseTypes(doc)
					.find((type) => type.name === "patient")
					?.properties.find((property) => property.name === "weight")
					?.data_type,
			).toBe(agreed);
		},
	);
	it("accepts a shared text property read by a typed starting answer", () => {
		const writer = (id: string) =>
			f({
				kind: "text",
				id,
				label: "Weight",
				caseWrite: { caseType: "patient", property: "weight" },
			});
		// The follow-up's writer opens on the case's value; as a whole-number
		// question it casts that value, and would stop on the other's text.
		const base = admittedCaseListDoc({
			fields: [writer("initial")],
			additionalForms: [
				{ name: "Followup", type: "followup", fields: [writer("updated")] },
			],
		});
		const later = Object.values(base.fields).find(
			(field) => field.id === "updated",
		);
		if (later === undefined || !("default_value" in later))
			throw new Error("The follow-up's writer opens on the case's value.");
		const opened = checked({
			...base,
			fields: {
				...base.fields,
				[later.uuid]: { ...later, kind: "int" as const } as typeof later,
			},
		});
		expect(findings(opened)).toEqual([]);
		expect(
			effectiveCaseTypes(opened)
				.find((type) => type.name === "patient")
				?.properties.find((property) => property.name === "weight")?.data_type,
		).toBe("text");
	});
	it("accepts a shared text property supplied by a later opening assignment", () => {
		const writer = (id: string) =>
			f({
				kind: "text",
				id,
				label: "Weight",
				caseWrite: { caseType: "patient", property: "weight" },
			});
		const base = admittedCaseListDoc({
			fields: [writer("initial")],
			additionalForms: [
				{ name: "Followup", type: "followup", fields: [writer("updated")] },
			],
		});
		const later = Object.values(base.fields).find(
			(field) => field.id === "updated",
		);
		const followup = Object.values(base.forms).find(
			(form) => form.name === "Followup",
		);
		if (later === undefined || followup === undefined)
			throw new Error("The follow-up asks the weight.");
		// The whole-number question starts from the case's value through the
		// form's opening assignment, not its default.
		const { default_value: _, ...withoutDefault } = later as typeof later & {
			default_value?: unknown;
		};
		const opened = checked({
			...base,
			fields: {
				...base.fields,
				[later.uuid]: {
					...withoutDefault,
					kind: "int" as const,
				} as typeof later,
			},
			forms: {
				...base.forms,
				[followup.uuid]: {
					...followup,
					openingAssignments: [
						{
							uuid: testUuid("weight-opening"),
							field: later.uuid,
							source: { kind: "own" },
							property: "weight",
						},
					],
				},
			},
		});
		expect(findings(opened)).toEqual([]);
		expect(opened.forms[followup.uuid].openingAssignments).toEqual([
			{
				uuid: testUuid("weight-opening"),
				field: later.uuid,
				source: { kind: "own" },
				property: "weight",
			},
		]);
		expect(
			effectiveCaseTypes(opened)
				.find((type) => type.name === "patient")
				?.properties.find((property) => property.name === "weight")?.data_type,
		).toBe("text");
	});
	it("collects a nested group writer and leaves a calculate-driven hidden writer to expression typing", () => {
		const base = admittedCaseListDoc({
			fields: [
				f({
					kind: "group",
					id: "details",
					label: "Details",
					children: [
						f({
							kind: "int",
							id: "weight",
							label: "Weight",
							caseWrite: { caseType: "patient", property: "weight" },
						}),
					],
				}),
				f({
					kind: "hidden",
					id: "computed",
					calculate: "1",
					caseWrite: { caseType: "patient", property: "computed" },
				}),
			],
		});
		const doc = checked({
			...base,
			caseTypes: [
				{
					name: "patient",
					properties: [
						{
							name: "weight",
							label: proseText("Weight"),
							data_type: "text" as const,
						},
						{
							name: "computed",
							label: proseText("Computed"),
							data_type: "int" as const,
						},
					],
				},
			],
		});
		const errors = findings(doc);
		expect(errors.map((error) => error.code)).toEqual([mismatch]);
		expect(errors[0].location.fieldId).toBe("weight");
	});
});
