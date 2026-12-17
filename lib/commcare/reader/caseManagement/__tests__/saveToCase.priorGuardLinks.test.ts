import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import { CaseRelationCatalog } from "@/lib/domain/caseRelations";
import { formField, term } from "@/lib/domain/expression";
import { withCandidate } from "../../candidate";
import { knownCaseTypesOf } from "../knownCaseTypes";
import { readHqApp } from "./heldReading";

const form = testUuid("photo-visit");
const note = testUuid("photo-note");
const selected = {
	identifier: "selected",
	targetType: "patient",
	relationship: "child",
} as const;
const independent = [
	{ ...selected, identifier: "other" },
	{ ...selected, targetType: "archive" },
	{ ...selected, relationship: "extension" as const },
];

/** An older reading stored selected on photo alone. When a current
 * reading has already recorded archive, the same declaration on photo
 * can exist independently of this writer. */
function savedPhoto(current: boolean) {
	const doc = buildDoc({
		caseTypes: [
			{ name: "patient", properties: [] },
			{
				name: "photo",
				properties: [],
				relations: [...independent, selected],
			},
			{
				name: "archive",
				properties: [],
				...(current && { relations: [selected] }),
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				forms: [
					{
						uuid: form,
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", uuid: note })],
					},
				],
			},
		],
	});
	return editDoc(doc, (doc) => {
		doc.forms[form].caseOperations = [
			{
				uuid: testUuid("photo-create"),
				id: "photo",
				action: "create",
				caseType: "photo",
				name: term(formField(note)),
				target: { kind: "new" },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "photo"],
					fixedGuardTypes: { text: "archive" },
				},
				links: [
					{
						...selected,
						target: { kind: "expression", expr: term(formField(note)) },
					},
				],
			},
		];
	});
}

it("keeps a declaration beside a lookup the older reader could never adopt", () => {
	const lookup = withCandidate(savedPhoto(false), (draft) => {
		const link = draft.forms[form].caseOperations?.[0]?.links?.[0];
		if (!link) throw new Error("Expected the photo connection.");
		link.nativeIndex = "lookup";
	});
	expect(knownCaseTypesOf(lookup).relationsOf?.("photo")).toContainEqual(
		selected,
	);
});

it.each([false, true])(
	"keeps independent connections after HQ changes a guarded writer (final type already recorded %s)",
	async (current) => {
		const saved = savedPhoto(current);
		const expected = current
			? [independent[0], independent[1], selected, independent[2]]
			: independent;
		const known = knownCaseTypesOf(saved);
		expect(known.relationsOf?.("photo")).toEqual(expected);
		expect(known.relationsOf?.("archive")).toEqual([]);

		const removed = withCandidate(saved, (draft) => {
			const create = draft.forms[form].caseOperations?.[0];
			if (!create) throw new Error("Expected the saved photo creation.");
			delete create.links;
		});
		for (const source of [saved, removed]) {
			const result = readHqApp(
				await readBackInput(saved, servedExport(source)),
			);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const graph = new CaseRelationCatalog(result.draft.doc.caseTypes ?? []);
			expect(graph.edges("photo")).toEqual(expected);
			expect(graph.edges("archive")).toEqual(
				source === saved ? [selected] : [],
			);
		}
	},
);
