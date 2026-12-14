import { testUuid } from "@/__tests__/helpers/uuid";
import { formField, term } from "@/lib/domain/expression";
import { buildDoc, caseListConfig, f } from "./docHelpers";

/** One held Save to Case block, with a worker list on one entry and a
 * patient list on the other. Only the first entry owns the physical form. */
export function sharedWorkerEntry(
	appId: string,
	change: "ordinary answer" | "external ID guard" | "implicit update",
	reverse = false,
) {
	const form = testUuid("worker-choice-content");
	const shared = testUuid("worker-choice-shared");
	const selection = testUuid("worker-choice-selection");
	const note = testUuid("worker-choice-note");
	const op = testUuid("worker-choice-save");
	const sourceType = reverse ? "patient" : "commcare-user";
	const entryType = reverse ? "commcare-user" : "patient";
	const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
	const doc = buildDoc(
		{
			appId,
			workerProperties: ["visit_note"],
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "visit_note", label: "Note", data_type: "text" },
					],
				},
			],
			modules: [
				{
					name: reverse ? "Patients" : "Workers",
					caseType: sourceType,
					caseListConfig: list(),
					forms: [
						{
							uuid: form,
							name: "Review",
							type: "followup",
							fields: [f({ kind: "text", id: "note", uuid: note })],
						},
					],
				},
				{
					name: reverse ? "Workers" : "Patients",
					caseType: entryType,
					caseListConfig: list(),
					forms: [{ uuid: shared, name: "Shared visit", type: "followup" }],
				},
			],
		},
		(draft) => {
			const [source, destination] = draft.moduleOrder;
			draft.modules[source].heldKind = "advanced";
			draft.modules[destination].heldKind = "advanced";
			draft.forms[form].caseSelections = [
				{
					uuid: selection,
					name: reverse ? "Patient" : "Worker",
					tag: "record",
					caseType: sourceType,
					source: { kind: "choose", module: source },
				},
			];
			draft.forms[form].caseOperations = [
				{
					action: "own",
					uuid: op,
					id: "save",
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "save"],
					},
					...(change !== "implicit update" && {
						writes: [
							{
								property:
									change === "external ID guard" ? "external_id" : "visit_note",
								value: term(formField(note)),
							},
						],
					}),
				},
			];
			draft.forms[shared].shadowOf = {
				form,
				selections: [
					{
						kind: "replace",
						selection,
						caseType: entryType,
						source: { kind: "choose", module: destination },
					},
				],
			};
		},
	);
	return { doc, form, shared, selection, op };
}
