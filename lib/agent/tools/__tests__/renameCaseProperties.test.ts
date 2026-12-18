/** Canonical commands over admitted documents and a controlled workspace host.
 * The actual gate and reducer run; persistence and SA/MCP transport are separate boundaries. */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { makeToolWorkspaceHarness } from "@/lib/agent/__tests__/fixtures";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	fieldCaseWriteViews,
	heldOnlyCaseWriteNameSentence,
} from "@/lib/domain";
import { formField, literal, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { settledCopyOf } from "@/lib/domain/settled";
import { expectAdmittedDoc } from "../../__tests__/admittedFixture";
import {
	renameCasePropertiesInputSchema,
	renameCasePropertiesTool,
} from "../renameCaseProperties";

const MODULE = testUuid("10000000-0000-4000-8000-000000000000");
const FORM = testUuid("20000000-0000-4000-8000-000000000000");
const FIELD = testUuid("30000000-0000-4000-8000-000000000000");
const OPERATION = testUuid("40000000-0000-4000-8000-000000000000");
const COLUMN = testUuid("50000000-0000-4000-8000-000000000000");
const OWN = testUuid("60000000-0000-4000-8000-000000000000");
const HELD = testUuid("70000000-0000-4000-8000-000000000000");
const CLOSED_FIELD = testUuid("80000000-0000-4000-8000-000000000000");

function fixture(): BlueprintDoc {
	const shape: BlueprintDocShape = {
		appId: "app",
		appName: "App",
		connectRoles: [],
		appSettings: { showSavedForms: false, showIncompleteForms: false },
		caseTypes: [
			{
				name: "patient",
				properties: ["phone", "email"].map((name) => ({
					name,
					label: proseText(name),
					data_type: "text" as const,
				})),
			},
		],
		modules: {
			[MODULE]: {
				uuid: MODULE,
				id: "patients",
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					columns: [
						{
							uuid: COLUMN,
							kind: "plain",
							field: "phone",
							header: "Phone",
						},
					],
					listColumnOrder: [COLUMN],
					detailColumnOrder: [COLUMN],
					searchInputs: [],
				},
			},
		},
		forms: {
			[FORM]: {
				uuid: FORM,
				id: "edit_patient",
				name: "Edit patient",
				type: "followup",
				caseOperations: [
					// The question saves its answer to the loaded patient's phone.
					{
						uuid: OWN,
						id: "patient",
						action: "own",
						writes: [{ property: "phone", value: term(formField(FIELD)) }],
					},
					// Another change saves a phone to a new patient.
					{
						uuid: OPERATION,
						id: "write_phone",
						action: "create",
						caseType: "patient",
						target: { kind: "new" },
						name: term(literal("Referred patient")),
						writes: [
							{
								property: "phone",
								value: term(literal("555-0100")),
							},
						],
					},
				],
			},
		},
		fields: {
			[FIELD]: {
				uuid: FIELD,
				id: "contact_number",
				kind: "text",
				label: proseText("Phone"),
			},
		},
		moduleOrder: [MODULE],
		formOrder: { [MODULE]: [FORM] },
		fieldOrder: { [FORM]: [FIELD] },
		fieldParent: { [FIELD]: FORM },
	};
	return settledCopyOf(shape);
}

describe("renameCaseProperties shared SA/MCP tool", () => {
	it("commits one exclusive semantic command and reports exact grouped document impact", async () => {
		const doc = fixture();
		const harness = makeToolWorkspaceHarness(expectAdmittedDoc(doc));
		const input = {
			renames: [
				{
					caseType: "patient",
					from: "phone",
					to: "primary_phone",
				},
			],
		};

		const outcome = await harness.runTool(renameCasePropertiesTool, input);

		expect(outcome.result).not.toHaveProperty("error");
		expect(outcome.mutations).toEqual([
			{
				kind: "renameCaseProperties",
				referenceScope: "all",
				renames: input.renames,
			},
		]);
		expect(harness.recordMutations).toHaveBeenCalledTimes(1);
		expect(harness.recordMutations.mock.calls[0]?.[1]).toBe(
			"case-properties:rename",
		);
		expect(harness.currentDoc().fields[FIELD].id).toBe("contact_number");
		expect(fieldCaseWriteViews(harness.currentDoc(), FIELD)).toEqual([
			expect.objectContaining({
				caseType: "patient",
				property: "primary_phone",
			}),
		]);
		expect(
			harness.currentDoc().forms[FORM].caseOperations?.[1]?.writes?.[0]
				?.property,
		).toBe("primary_phone");
		expect(
			harness.currentDoc().caseTypes?.[0]?.properties.map(({ name }) => name),
		).toEqual(["primary_phone", "email"]);
		expect(
			harness.currentDoc().modules[MODULE].caseListConfig?.columns[0],
		).toMatchObject({ field: "primary_phone" });

		expect(outcome.result).toMatchObject({
			renames: input.renames,
			impact: {
				totalOccurrences: 4,
				totalCarriers: 4,
				groups: [
					{ key: "field-writers", occurrences: 1, carriers: 1 },
					{
						key: "case-operation-writes",
						occurrences: 1,
						carriers: 1,
					},
					{ key: "typed-reads", occurrences: 1, carriers: 1 },
					{
						key: "catalog-declarations",
						occurrences: 1,
						carriers: 1,
					},
				],
				byRename: [{ ...input.renames[0], occurrences: 4 }],
			},
			summary: { count: 1 },
		});
	});

	it("refuses an occupied destination without persisting a partial edit", async () => {
		const doc = fixture();
		const harness = makeToolWorkspaceHarness(expectAdmittedDoc(doc));

		const outcome = await harness.runTool(renameCasePropertiesTool, {
			renames: [{ caseType: "patient", from: "phone", to: "email" }],
		});

		expect(outcome.mutations).toEqual([]);
		expect(harness.currentDoc()).toBe(doc);
		expect(harness.recordMutations).not.toHaveBeenCalled();
		expect(outcome.result).toEqual({
			error: expect.stringContaining("Nothing was changed"),
		});
	});

	it("requires a complete nonempty canonical relation at the callable boundary", () => {
		expect(
			renameCasePropertiesInputSchema.safeParse({
				renames: [
					{ caseType: "patient", from: "first.name", to: "first_name" },
				],
			}).success,
		).toBe(true);
		expect(
			renameCasePropertiesInputSchema.safeParse({ renames: [] }).success,
		).toBe(false);
		expect(
			renameCasePropertiesInputSchema.safeParse({
				renames: [{ caseType: "patient", from: "phone" }],
			}).success,
		).toBe(false);
		expect(
			renameCasePropertiesInputSchema.safeParse({
				renames: [{ caseType: "patient", from: "phone", to: "external-id" }],
			}).success,
		).toBe(false);
		expect(
			renameCasePropertiesInputSchema.safeParse({
				renames: [
					{
						caseType: "patient",
						from: "phone",
						to: "primary_phone",
						field: "contact_number",
					},
				],
			}).success,
		).toBe(false);
	});

	// An app brought in from CommCare HQ whose Save to Case block saves the
	// `closed` leaf from a question. The reading's mark holds that leaf under
	// its own name only (`CaseOperationWrite.reservedName`).
	function heldClosed(): BlueprintDoc {
		const doc = fixture();
		const shape: BlueprintDocShape = {
			...doc,
			forms: {
				...doc.forms,
				[FORM]: {
					...doc.forms[FORM],
					caseOperations: [
						...(doc.forms[FORM].caseOperations ?? []),
						{
							uuid: HELD,
							id: "review",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [
								{
									property: "closed",
									reservedName: true,
									value: term(formField(CLOSED_FIELD)),
								},
							],
						},
					],
				},
			},
			fields: {
				...doc.fields,
				[CLOSED_FIELD]: {
					uuid: CLOSED_FIELD,
					id: "closed_answer",
					kind: "text",
					label: proseText("Closed"),
				},
			},
			fieldOrder: { [FORM]: [FIELD, CLOSED_FIELD] },
			fieldParent: { ...doc.fieldParent, [CLOSED_FIELD]: FORM },
		};
		return settledCopyOf(shape);
	}

	const heldWrite = (doc: BlueprintDoc) =>
		doc.forms[FORM].caseOperations?.find(({ uuid }) => uuid === HELD)
			?.writes?.[0];

	it("drops the reading's mark from a held leaf renamed to a name of the author's own", async () => {
		const harness = makeToolWorkspaceHarness(expectAdmittedDoc(heldClosed()));
		const outcome = await harness.runTool(renameCasePropertiesTool, {
			renames: [{ caseType: "patient", from: "closed", to: "visit_closed" }],
		});
		expect(outcome.result).not.toHaveProperty("error");
		expect(heldWrite(harness.currentDoc())).toEqual({
			property: "visit_closed",
			value: term(formField(CLOSED_FIELD)),
		});
	});

	it("refuses renaming a held leaf to another name CommCare keeps for the case", async () => {
		const doc = expectAdmittedDoc(heldClosed());
		const harness = makeToolWorkspaceHarness(doc);
		const outcome = await harness.runTool(renameCasePropertiesTool, {
			renames: [{ caseType: "patient", from: "closed", to: "userid" }],
		});
		expect(outcome.mutations).toEqual([]);
		expect(harness.currentDoc()).toBe(doc);
		expect(JSON.stringify(outcome.result)).toContain(
			JSON.stringify(heldOnlyCaseWriteNameSentence("userid")).slice(1, -1),
		);
	});
});
