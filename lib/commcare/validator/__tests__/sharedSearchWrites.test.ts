import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	NEW_APP_SETTINGS,
	type Platform,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	concat,
	type Expression,
	formField,
	literal,
	term,
} from "@/lib/domain/expression";

const parent = testUuid("record-note");
const shared = testUuid("visit-note");
const selection = testUuid("household-choice");
const note = testUuid("note");
const save = testUuid("save-note");
const visits = testUuid("visits");

function addVisitSearch(
	value: Expression,
	clinicNote: "text" | "date",
	runsOnlyOn: Platform,
) {
	const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
	const record = (name: string, data_type: "text" | "date") => ({
		name,
		properties: [{ name: "note", label: "Note", data_type }],
	});
	const doc = buildDoc(
		{
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn },
			caseTypes: [
				record("household", "text"),
				record("visit", "text"),
				record("clinic", clinicNote),
			],
			modules: [
				{
					name: "Households",
					caseType: "household",
					caseListConfig: list(),
					forms: [
						{
							uuid: parent,
							name: "Record note",
							type: "followup",
							fields: [{ uuid: note, kind: "text", id: "note" }],
						},
					],
				},
				{
					uuid: visits,
					name: "Visits",
					caseType: "visit",
					caseListConfig: { ...list(), additionalCaseTypes: ["clinic"] },
					forms: [{ uuid: shared, name: "Visit note", type: "followup" }],
				},
			],
		},
		(draft) => {
			const [households] = draft.moduleOrder;
			draft.modules[households].heldKind = "advanced";
			draft.modules[visits].heldKind = "advanced";
			draft.forms[parent].caseSelections = [
				{
					uuid: selection,
					name: "Household",
					tag: "destination",
					caseType: "household",
					source: { kind: "choose", module: households },
				},
			];
			draft.forms[parent].caseOperations = [
				{
					action: "own",
					uuid: save,
					id: "save",
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "save"],
					},
					writes: [{ property: "note", value }],
				},
			];
			draft.forms[shared].shadowOf = {
				form: parent,
				selections: [
					{
						kind: "replace",
						selection,
						caseType: "visit",
						source: { kind: "choose", module: visits },
					},
				],
			};
		},
	);
	// Advanced browse offers only visits. Standalone Search can supply a clinic.
	assertAdmittedDoc(doc);
	return mutationCommitVerdict(
		doc,
		[
			{
				kind: "addSearchInput",
				moduleUuid: visits,
				searchInput: simpleSearchInputDef(
					testUuid("visit-id"),
					"case_id",
					"Visit ID",
					"text",
					"case_id",
				),
			},
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
}

it.each([
	["a text answer", term(formField(note))],
	["a calculation", concat(term(literal("Visit ")), term(formField(note)))],
] as const)(
	"checks %s saved by Visit note when Android Search can supply a clinic",
	(_, value) => {
		expect(addVisitSearch(value, "text", "android").ok).toBe(true);
		// Web Apps checks the returned ID against the original visit list.
		expect(addVisitSearch(value, "date", "web-apps").ok).toBe(true);
		expect(addVisitSearch(value, "date", "android")).toMatchObject({
			ok: false,
			findings: [
				{
					code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
					location: { formUuid: parent, field: save },
				},
			],
		});
	},
);
