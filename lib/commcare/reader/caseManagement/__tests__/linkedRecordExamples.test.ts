import { readFileSync } from "node:fs";
import { freeze } from "immer";
import { expect, it } from "vitest";
import { planCasePropertyRenames } from "@/lib/doc/casePropertyRenames";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { planFieldCaseWrite } from "@/lib/doc/fieldCaseWriteMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { referencingSlotsOf } from "@/lib/doc/referenceIndex";
import { casePropertyTargetKey, proseText } from "@/lib/domain";
import {
	fieldCaseWriteViewKey,
	formCaseWriteViews,
} from "@/lib/domain/caseWriteViews";
import { settledCopyOf } from "@/lib/domain/settled";
import { exportedBody } from "../../__tests__/novaExport";
import { linkedExamples, readLinkedExample } from "./linkedRecordExamples";

it.each(linkedExamples)(
	"imports and re-emits %s",
	async (id, menu, form, identifier, property, path) => {
		const doc = await readLinkedExample(id, "linked-example");
		const moduleUuid = doc.moduleOrder[menu];
		const formUuid = doc.formOrder[moduleUuid][form];
		expect(
			doc.forms[formUuid].caseOperations?.flatMap((op) => op.writes ?? []),
		).toContainEqual(
			expect.objectContaining({
				property,
				fromLinkedRecord: true,
				via: identifier.split("/").map((step) => ({ identifier: step })),
			}),
		);
		const [field, views] =
			[...formCaseWriteViews(doc, formUuid)].find(([, views]) =>
				views.some((view) => view.fromLinkedRecord),
			) ?? [];
		const view = views?.find((view) => view.fromLinkedRecord);
		if (!field || !view)
			throw new Error("The question is missing its linked save.");
		const rows: { id: string; holds?: { pointer: string }[] }[] = JSON.parse(
			readFileSync("proof/matrix/variants.json", "utf8"),
		);
		const pointer = rows.find((row) => row.id === id)?.holds?.[0]?.pointer;
		const opIndex = doc.forms[formUuid].caseOperations?.findIndex(
			(op) => op.uuid === view.operationUuid,
		);
		const writeIndex = doc.forms[formUuid].caseOperations?.[
			opIndex ?? -1
		]?.writes?.findIndex((write) => write.fromLinkedRecord);
		expect(pointer).toBe(
			`/caseOperations/${opIndex}/writes/${writeIndex}/fromLinkedRecord`,
		);
		expect(
			planFieldCaseWrite(
				doc,
				field,
				{ caseType: "commcare-user", property: "note", fromLinkedRecord: true },
				{ replace: fieldCaseWriteViewKey(view) },
			).ok,
		).toBe(false);
		const edited = planFieldCaseWrite(
			doc,
			field,
			{
				caseType: view.caseType,
				property: "revised_note",
				via: view.via,
				fromLinkedRecord: true,
			},
			{ replace: fieldCaseWriteViewKey(view) },
		);
		if (!edited.ok) throw new Error(edited.message);
		const verdict = mutationCommitVerdict(
			doc,
			edited.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		expect(
			verdict.nextDoc.forms[formUuid].caseOperations?.find(
				(op) => op.uuid === view.operationUuid,
			)?.writes,
		).toContainEqual(
			expect.objectContaining({
				property: "revised_note",
				fromLinkedRecord: true,
				via: identifier.split("/").map((step) => ({ identifier: step })),
			}),
		);

		const emitted = exportedBody(doc);
		const modules = emitted.modules as {
			forms: {
				actions: {
					load_update_cases?: { case_properties: Record<string, unknown> }[];
					update_case?: { update: Record<string, unknown> };
				};
			}[];
		}[];
		const actions = modules[menu].forms[form].actions;
		const updates = id.startsWith("hq-advanced/")
			? actions.load_update_cases?.[0].case_properties
			: actions.update_case?.update;
		expect(updates?.[`${identifier}/${property}`]).toMatchObject({
			question_path: path,
			update_mode: "always",
		});
	},
);

it("keeps the saved property key when a literal parent link can reach beyond the app’s declared relationships", async () => {
	const [id, menu, form, identifier, property] = linkedExamples[0];
	const open = structuredClone(await readLinkedExample(id, "linked-rename"));
	const moduleUuid = open.moduleOrder[menu];
	const formUuid = open.formOrder[moduleUuid][form];
	const origin = open.caseTypes?.find(
		(type) => type.name === open.modules[moduleUuid].caseType,
	);
	if (!open.caseTypes || !origin) throw new Error("Missing original case type");
	const types = ["district", "outreach"];
	origin.relations = types.map((targetType) => ({
		identifier,
		targetType,
		relationship: "child",
	}));
	for (const name of [...types, "other-record"])
		open.caseTypes.push({
			name,
			properties: [
				{ name: property, label: proseText("Members"), data_type: "int" },
			],
		});
	// The link can also reach cases of a type without this property.
	// Moving a value into its path would expose it to an existing write.
	open.caseTypes.push({
		name: "new-record",
		properties: [
			{ name: "visiting", label: proseText("Visits"), data_type: "int" },
		],
	});
	const doc = settledCopyOf(freeze(open, true));
	expect(
		planCasePropertyRenames(doc, {
			kind: "renameCaseProperties",
			referenceScope: "all" as const,
			renames: [{ caseType: "new-record", from: "visiting", to: property }],
		}),
	).toMatchObject({
		ok: false,
		issue: { reason: "shared-write-changes-meaning", linkedProperty: property },
	});
	for (const type of [...types, "other-record"])
		expect(
			referencingSlotsOf(doc, casePropertyTargetKey(type, property)).get(
				formUuid,
			),
		).toContain("case_operation_write_property");
	const renames = types.map((caseType) => ({
		caseType,
		from: property,
		to: "visiting",
	}));
	expect(
		planCasePropertyRenames(doc, {
			kind: "renameCaseProperties",
			referenceScope: "all" as const,
			renames: [renames[0]],
		}),
	).toMatchObject({
		ok: false,
		issue: { reason: "shared-write-changes-meaning" },
	});
	for (const batch of [
		renames,
		[...renames, { caseType: "other-record", from: property, to: "visiting" }],
	])
		expect(
			planCasePropertyRenames(doc, {
				kind: "renameCaseProperties",
				referenceScope: "all" as const,
				renames: batch,
			}),
		).toMatchObject({
			ok: false,
			issue: { reason: "shared-write-changes-meaning" },
		});
	const output = exportedBody(doc).modules as {
		forms: { actions: { update_case: { update: Record<string, unknown> } } }[];
	}[];
	expect(
		output[menu].forms[form].actions.update_case.update[
			`${identifier}/${property}`
		],
	).toMatchObject({
		question_path: "/data/members",
	});
});
