/**
 * A case list's tile grouping is a reader of the case property it tests, and
 * stays one after any commit that leaves it in place. Two answers depend on
 * knowing that: whether the property may be removed (the check the agent's
 * and MCP's remove-properties tool runs before it commits) and what the app
 * settings' "written outside this app" dialog lists as reading a property no
 * form saves. Each case commits its batches through the commit gate, then
 * asks those two questions of the document the gate admitted.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { planFieldCaseWrite } from "@/lib/doc/fieldCaseWriteMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import type { BlueprintDoc, Mutation } from "@/lib/doc/types";
import { unusedCasePropertyError } from "@/lib/doc/unusedCaseProperty";
import { unwrittenPropertyCards } from "@/lib/doc/unwrittenProperties";
import { plainColumn, tileCell } from "@/lib/domain";
import { proseText } from "@/lib/domain/prose";

const MODULE = testUuid("grouped-patients");
const NAME_COLUMN = testUuid("grouped-name-column");
const WRITER = testUuid("grouped-written");

/** A patient list drawn as tiles, grouped by whether each case's `property`
 *  reads "review". */
function groupedPatients(property: string, formWrites?: string): BlueprintDoc {
	return buildDoc({
		appName: "Clinic",
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "case_name", label: proseText("Name") }],
			},
		],
		modules: [
			{
				uuid: "grouped-patients",
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					columns: [
						{
							...plainColumn(NAME_COLUMN, "case_name", "Name"),
							tile: tileCell(0, 0, 6, 1),
						},
					],
					searchInputs: [],
					tile: {
						grouping: {
							identifier: "parent",
							headerRows: 1,
							test: {
								kind: "match-text",
								operation: "=",
								value: { kind: "case-leaf", leaf: { name: property } },
								pattern: { kind: "text", value: "review" },
							},
						},
					},
				},
				forms: [
					{
						uuid: "grouped-register",
						name: "Register",
						type: "registration",
						fields: [
							{
								kind: "text",
								id: "name",
								uuid: "grouped-name",
								caseWrite: { caseType: "patient", property: "case_name" },
							},
							...(formWrites === undefined
								? []
								: [
										{
											kind: "text" as const,
											id: formWrites,
											uuid: "grouped-written",
											caseWrite: { caseType: "patient", property: formWrites },
										},
									]),
						],
					},
				],
			},
		],
	});
}

/** Commit `batch` the way every editor does: through the commit gate. */
function commit(doc: BlueprintDoc, batch: readonly Mutation[]): BlueprintDoc {
	const verdict = mutationCommitVerdict(
		doc,
		admitMutationBatch(batch),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok)
		throw new Error(
			`The gate refused the batch: ${JSON.stringify({ ...verdict, nextDoc: undefined }).slice(0, 3000)}`,
		);
	return verdict.nextDoc;
}

/** What the app settings' "written outside this app" dialog says reads
 *  `property`, or `undefined` when the dialog does not list it. */
function readsListedFor(doc: BlueprintDoc, property: string) {
	return unwrittenPropertyCards(doc).find(
		(card) => card.caseType === "patient" && card.property === property,
	)?.reads;
}

const GROUPING_READ = [
	expect.stringContaining("a grouped tile condition in module"),
];

const declareStage: Mutation = {
	kind: "addCaseProperty",
	caseType: "patient",
	property: { name: "stage", label: proseText("Stage"), data_type: "text" },
};
const renameMenu = (newId: string): Mutation => ({
	kind: "renameModule",
	uuid: MODULE,
	newId,
});

const batches = [
	["declaring the property alone", [declareStage]],
	[
		"renaming the menu, then declaring the property",
		[renameMenu("patients_two"), declareStage],
	],
	[
		"renaming the menu, declaring the property, renaming the menu again",
		[renameMenu("patients_two"), declareStage, renameMenu("patients_three")],
	],
	[
		"declaring the property, then renaming the menu",
		[declareStage, renameMenu("patients_two")],
	],
] as const;

describe("a case list tile grouping that reads a property declared in the same batch", () => {
	for (const [how, batch] of batches) {
		it(`removing the property is refused while the tile grouping still reads it (${how})`, () => {
			const doc = commit(groupedPatients("stage"), batch);
			expect(
				unusedCasePropertyError(doc, "patient", "stage"),
				"the property the tile grouping reads was offered for removal",
			).toEqual(expect.stringContaining("still used"));
		});

		it(`the app lists the property as written outside the app, read by the tile grouping (${how})`, () => {
			const doc = commit(groupedPatients("stage"), batch);
			expect(
				readsListedFor(doc, "stage"),
				"the tile grouping's read of an unwritten property went unreported",
			).toEqual(GROUPING_READ);
		});
	}
});

/** After `start`, declare `property` in the catalog, then stop the only
 *  question that saved it from saving it, each step its own commit as a
 *  person makes them. The tile grouping is then the property's one use. */
function declareThenDropTheWriter(
	start: BlueprintDoc,
	property: string,
): BlueprintDoc {
	const declared = commit(start, [
		{
			kind: "addCaseProperty",
			caseType: "patient",
			property: {
				name: property,
				label: proseText("Review"),
				data_type: "text",
			},
		},
	]);
	const stopSaving = planFieldCaseWrite(declared, WRITER, null);
	if (!stopSaving.ok) throw new Error(stopSaving.message);
	return commit(declared, stopSaving.mutations);
}

describe("a tile grouping on a property only a form saves, after the property is renamed", () => {
	const renamed = () =>
		commit(groupedPatients("w", "w"), [
			{
				kind: "renameCaseProperties",
				referenceScope: "all" as const,
				renames: [{ caseType: "patient", from: "w", to: "z" }],
			},
		]);

	it("the rename moves the tile grouping to the new name", () => {
		const doc = renamed();
		const grouping = doc.modules[MODULE].caseListConfig?.tile?.grouping;
		expect(grouping?.test).toMatchObject({
			value: { kind: "case-leaf", leaf: { name: "z" } },
		});
	});

	it("removing the renamed property is refused once the tile grouping is its only use", () => {
		const doc = declareThenDropTheWriter(renamed(), "z");
		expect(
			unusedCasePropertyError(doc, "patient", "z"),
			"the property the tile grouping reads was offered for removal",
		).toEqual(expect.stringContaining("still used"));
	});

	it("the app lists the renamed property as written outside the app once no form saves it", () => {
		const doc = declareThenDropTheWriter(renamed(), "z");
		expect(
			readsListedFor(doc, "z"),
			"the tile grouping's read of an unwritten property went unreported",
		).toEqual(GROUPING_READ);
	});

	it("without the rename, the same steps leave the tile grouping as the property's recorded use", () => {
		const doc = declareThenDropTheWriter(groupedPatients("z", "z"), "z");
		expect(unusedCasePropertyError(doc, "patient", "z")).toEqual(
			expect.stringContaining("still used"),
		);
		expect(readsListedFor(doc, "z")).toEqual(GROUPING_READ);
	});
});
