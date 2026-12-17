/**
 * A menu brought in from CommCare HQ can hold its Register button's saved
 * files (`Module.dormantRegistrationMedia`), which CommCare shows only while
 * the menu shows its forms in the menu above without a Register action of
 * its own. The files stay in the document when the author turns that off, so
 * every consumer that guards what the document stores (the deletion guard,
 * the commit kernel's reverse index, a Project move) must still see them,
 * while the export manifest follows what is emitted. A failure here lets the
 * asset be deleted or left behind by a move, and turning the setting back
 * on then names a file the Project no longer holds.
 */
import { describe, expect, it } from "vitest";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { expectAdmittedDoc } from "@/lib/agent/__tests__/admittedFixture";
import { blueprintMediaRequirements } from "@/lib/db/canonicalCommitKernel";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { type BlueprintDoc, proseText } from "@/lib/domain";
import {
	asWalkableDoc,
	collectAssetRefs,
	collectRealAssetRefs,
	remapAssetRefs,
} from "@/lib/domain/mediaRefs";
import { carriersForAsset } from "@/lib/media/assetDeletion";

const HOST = testUuid("saved-register-host");
const ICON = testMediaAssetId("saved-register-icon");
const AUDIO = testMediaAssetId("saved-register-audio");

/** `Patients` shows its forms in the menu above and holds the saved files of
 *  the Register button for `Register patient`, or has turned that off. */
function docWithSavedRegisterFiles(showsFormsAbove: boolean): BlueprintDoc {
	const built = buildDoc({
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				uuid: "saved-register-host",
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: "saved-register-visit",
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: proseText("Note") })],
					},
				],
			},
			{
				uuid: "saved-register-registration",
				name: "Registration",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: "saved-register-form",
						name: "Register patient",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "case_name",
								label: proseText("Name"),
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
						],
					},
				],
			},
		],
	});
	const doc = editDoc(built, (doc) => {
		doc.modules[HOST] = {
			...doc.modules[HOST],
			...(showsFormsAbove && { formsInMenuAbove: true }),
			dormantRegistrationMedia: {
				formUuid: testUuid("saved-register-form"),
				postSubmit: "case-list",
				filesByCode: { en: { icon: ICON, audioLabel: AUDIO } },
			},
		};
	});
	return expectAdmittedDoc(doc);
}

describe("a menu's saved Register files", () => {
	it.each([
		["shows its forms in the menu above", true],
		["no longer shows its forms in the menu above", false],
	])("stay guarded and movable while the menu %s", (_, showsFormsAbove) => {
		const doc = docWithSavedRegisterFiles(showsFormsAbove);

		// The deletion guard names the carrier that still holds each file,
		// and says when the menu keeps a file it does not show.
		const carrier = showsFormsAbove
			? "the Register button on Patients's case list (en)"
			: "the Register files from CommCare HQ that Patients's case list keeps and does not show now (en)";
		expect(carriersForAsset(doc, ICON)).toEqual([carrier]);
		expect(carriersForAsset(doc, AUDIO)).toEqual([carrier]);

		// The commit kernel indexes and checks each stored file.
		expect(
			blueprintMediaRequirements(doc).filter(
				(requirement) =>
					requirement.assetId === ICON || requirement.assetId === AUDIO,
			),
		).toEqual([
			expect.objectContaining({ assetId: ICON, expectedKind: "image" }),
			expect.objectContaining({ assetId: AUDIO, expectedKind: "audio" }),
		]);

		// A Project move copies each file and repoints the block at the copy.
		const persisted = toPersistableDoc(doc);
		expect(collectRealAssetRefs(asWalkableDoc(persisted))).toEqual(
			expect.arrayContaining([ICON, AUDIO]),
		);
		const copy = testMediaAssetId("saved-register-icon-copy");
		const moved = remapAssetRefs(persisted, new Map([[ICON, copy]]));
		expect(
			moved.modules[HOST]?.dormantRegistrationMedia?.filesByCode.en,
		).toEqual({ icon: copy, audioLabel: AUDIO });
		expect(collectRealAssetRefs(asWalkableDoc(moved))).toContain(copy);

		// The export manifest carries the files only while they are emitted.
		const exported = collectAssetRefs(doc);
		expect(exported.has(ICON)).toBe(showsFormsAbove);
		expect(exported.has(AUDIO)).toBe(showsFormsAbove);
	});
});

describe("removing the menu holding the form a saved Register block names", () => {
	it.each([
		["shows its forms in the menu above", true],
		["no longer shows its forms in the menu above", false],
	])(
		"removes the block and frees its files while the menu %s",
		(_, showsFormsAbove) => {
			const doc = docWithSavedRegisterFiles(showsFormsAbove);
			const verdict = mutationCommitVerdict(
				doc,
				[
					{
						kind: "removeModule",
						uuid: testUuid("saved-register-registration"),
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
			const next = verdict.nextDoc;
			// CommCare can never show the files again, so nothing keeps them.
			expect(next.modules[HOST]?.dormantRegistrationMedia).toBeUndefined();
			expect(carriersForAsset(next, ICON)).toEqual([]);
			expect(carriersForAsset(next, AUDIO)).toEqual([]);
		},
	);
});
