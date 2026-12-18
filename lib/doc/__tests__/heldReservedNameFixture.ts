/**
 * An app brought in from CommCare HQ whose Save to Case block saves the
 * `closed` leaf of the loaded patient, held by the reading's mark
 * (`CaseOperationWrite.reservedName`), and the rename of that leaf. Shared by
 * the builder's undo tests and the guarded writer's.
 */
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { expectAdmittedDoc } from "@/lib/agent/__tests__/admittedFixture";
import type { Mutation } from "@/lib/doc/types";
import type { BlueprintDoc, Expression } from "@/lib/domain";
import { formField, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";

export const MODULE = testUuid("10000000-0000-4000-8000-00000000a001");
export const FORM = testUuid("20000000-0000-4000-8000-00000000a001");
export const PHONE_FIELD = testUuid("30000000-0000-4000-8000-00000000a001");
export const CLOSED_FIELD = testUuid("30000000-0000-4000-8000-00000000a002");
export const OWN = testUuid("40000000-0000-4000-8000-00000000a001");
export const HELD = testUuid("40000000-0000-4000-8000-00000000a002");
export const COLUMN = testUuid("50000000-0000-4000-8000-00000000a001");
export const SECOND_FORM = testUuid("20000000-0000-4000-8000-00000000a002");
export const SECOND_CLOSED_FIELD = testUuid(
	"30000000-0000-4000-8000-00000000a003",
);
export const SECOND_HELD = testUuid("40000000-0000-4000-8000-00000000a003");
export const SECOND_OWN = testUuid("40000000-0000-4000-8000-00000000a004");

/** An app brought in from CommCare HQ whose Save to Case block saves the
 *  `closed` leaf of the loaded patient from a question, held by the
 *  reading's mark. With `secondForm`, a second followup form of the menu
 *  holds the same write. */
export function heldClosed({ secondForm = false } = {}): BlueprintDoc {
	const second: {
		readonly form: BlueprintDoc["forms"];
		readonly field: BlueprintDoc["fields"];
	} = secondForm
		? {
				form: {
					[SECOND_FORM]: {
						uuid: SECOND_FORM,
						id: "close_patient",
						name: "Close patient",
						type: "followup" as const,
						caseOperations: [
							{ uuid: SECOND_OWN, id: "patient", action: "own" as const },
							{
								uuid: SECOND_HELD,
								id: "close",
								action: "update" as const,
								caseType: "patient",
								target: { kind: "session" as const },
								writes: [
									{
										property: "closed",
										reservedName: true,
										value: term(formField(SECOND_CLOSED_FIELD)),
									},
								],
							},
						],
					},
				},
				field: {
					[SECOND_CLOSED_FIELD]: {
						uuid: SECOND_CLOSED_FIELD,
						id: "closed_answer",
						kind: "text" as const,
						label: proseText("Closed"),
					},
				},
			}
		: { form: {}, field: {} };
	return expectAdmittedDoc({
		appId: "app",
		appName: "App",
		connectRoles: [],
		appSettings: { showSavedForms: false, showIncompleteForms: false },
		caseTypes: [
			{
				name: "patient",
				properties: ["phone"].map((name) => ({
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
						{ uuid: COLUMN, kind: "plain", field: "phone", header: "Phone" },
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
				id: "review_patient",
				name: "Review patient",
				type: "followup",
				caseOperations: [
					{
						uuid: OWN,
						id: "patient",
						action: "own",
						writes: [
							{ property: "phone", value: term(formField(PHONE_FIELD)) },
						],
					},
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
			...second.form,
		},
		fields: {
			...second.field,
			[PHONE_FIELD]: {
				uuid: PHONE_FIELD,
				id: "contact_number",
				kind: "text",
				label: proseText("Phone"),
			},
			[CLOSED_FIELD]: {
				uuid: CLOSED_FIELD,
				id: "closed_answer",
				kind: "text",
				label: proseText("Closed"),
			},
		},
		moduleOrder: [MODULE],
		formOrder: { [MODULE]: secondForm ? [FORM, SECOND_FORM] : [FORM] },
		fieldOrder: {
			[FORM]: [PHONE_FIELD, CLOSED_FIELD],
			...(secondForm && { [SECOND_FORM]: [SECOND_CLOSED_FIELD] }),
		},
		fieldParent: {
			[PHONE_FIELD]: FORM,
			[CLOSED_FIELD]: FORM,
			...(secondForm && { [SECOND_CLOSED_FIELD]: SECOND_FORM }),
		},
	});
}

/** The same Save to Case block setting Date opened. A previous edit to
 * a date-valued source may already have cleared the imported mark. */
export function historicalOpening(
	value: Expression,
	mark: boolean | "lookup" = true,
): BlueprintDoc {
	return editDoc(heldClosed(), (draft) => {
		const opening = draft.forms[FORM]?.caseOperations?.find(
			({ uuid }) => uuid === HELD,
		)?.writes?.[0];
		if (!opening) throw new Error("Missing the held write.");
		opening.property = "date_opened";
		opening.value = value;
		if (mark) opening.reservedName = mark;
		else delete opening.reservedName;
	});
}

export const HELD_CLOSED_RENAME = {
	kind: "renameCaseProperties",
	referenceScope: "all" as const,
	renames: [{ caseType: "patient", from: "closed", to: "visit_closed" }],
} as const satisfies Mutation;
