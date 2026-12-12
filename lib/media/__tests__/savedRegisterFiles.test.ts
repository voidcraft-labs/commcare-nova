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
import { produce } from "immer";
import { assert, describe, expect, it } from "vitest";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { expectAdmittedDoc } from "@/lib/agent/__tests__/admittedFixture";
import { blueprintMediaRequirements } from "@/lib/db/canonicalCommitKernel";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { applyMutations } from "@/lib/doc/mutations";
import { projectBuilderLanguageMutations } from "@/lib/doc/projectBuilderLanguageMutations";
import { mutationSchema } from "@/lib/doc/types";
import { removeUnusedRegisterFiles } from "@/lib/doc/unusedRegisterFiles";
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
	const doc = buildDoc({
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
	doc.modules[HOST] = {
		...doc.modules[HOST],
		...(showsFormsAbove && { formsInMenuAbove: true }),
		dormantRegistrationMedia: {
			formUuid: testUuid("saved-register-form"),
			postSubmit: "case-list",
			filesByCode: { en: { icon: ICON, audioLabel: AUDIO } },
		},
	};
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

describe("removing unused Register files", () => {
	it("clears only the saved links in every language and keeps files the live button uses protected", () => {
		const doc = expectAdmittedDoc(
			produce(docWithSavedRegisterFiles(false), (draft) => {
				const host = draft.modules[HOST];
				const saved = host.dormantRegistrationMedia;
				assert(saved);
				saved.filesByCode.es = { audioLabel: AUDIO };
				host.caseListRegistrationForm = {
					kind: "always",
					formUuid: saved.formUuid,
					afterSubmit: "new-case",
					icon: ICON,
				};
				draft.localization = {
					sourceLanguage: "eng",
					defaultLanguage: "eng",
					languageOrder: ["eng", "spa"],
					wireCodes: { eng: "en", spa: "es" },
					translations: { spa: {} },
				};
			}),
		);
		const edit = removeUnusedRegisterFiles(doc, HOST);
		assert(edit);
		const projected = projectBuilderLanguageMutations(doc, "spa", [edit]);
		assert(projected.ok);
		expect(carriersForAsset(doc, AUDIO)).toHaveLength(2);
		expect(carriersForAsset(doc, ICON)).toHaveLength(2);
		const verdict = mutationCommitVerdict(
			doc,
			projected.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		assert(verdict.ok);
		const next = verdict.nextDoc;
		expect(next.modules[HOST]).toEqual({
			...doc.modules[HOST],
			dormantRegistrationMedia: {
				formUuid: testUuid("saved-register-form"),
				postSubmit: "case-list",
				filesByCode: {},
			},
		});
		expect(next.forms).toEqual(doc.forms);
		expect(removeUnusedRegisterFiles(next, HOST)).toBeUndefined();
		expect(carriersForAsset(next, AUDIO)).toEqual([]);
		expect(carriersForAsset(next, ICON)).toEqual([
			"the Register button on Patients's case list",
		]);
		expect(blueprintMediaRequirements(next).map((ref) => ref.assetId)).toEqual([
			ICON,
		]);
		expect(collectAssetRefs(next)).toEqual(collectAssetRefs(doc));

		const persisted = admitMutationBatch(
			JSON.parse(JSON.stringify(verdict.mutations)),
		);
		const replay = produce(doc, (draft) => {
			applyMutations(draft, persisted);
		});
		expect(toPersistableDoc(replay)).toEqual(toPersistableDoc(next));
		expect(
			mutationSchema.safeParse({ ...edit, patch: { hiddenFromMenu: true } })
				.success,
		).toBe(false);
	});

	it("refuses a stale removal before commit and leaves a changed menu alone on replay", () => {
		const doc = docWithSavedRegisterFiles(false);
		const edit = removeUnusedRegisterFiles(doc, HOST);
		assert(edit);
		const active = docWithSavedRegisterFiles(true);
		expect(removeUnusedRegisterFiles(active, HOST)).toBeUndefined();
		for (const changed of [
			active,
			produce(doc, (draft) => {
				const saved = draft.modules[HOST].dormantRegistrationMedia;
				assert(saved);
				saved.filesByCode.en.icon = testMediaAssetId("replacement");
			}),
			produce(doc, (draft) => {
				const saved = draft.modules[HOST].dormantRegistrationMedia;
				assert(saved);
				saved.postSubmit = "new-case";
			}),
		]) {
			expectAdmittedDoc(changed);
			const verdict = mutationCommitVerdict(
				changed,
				[edit],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict).toMatchObject({
				ok: false,
				findings: [{ code: "MUTATION_TARGET_INVALID" }],
			});
			const replay = produce(changed, (draft) => {
				applyMutations(draft, [edit]);
			});
			expect(toPersistableDoc(replay)).toEqual(toPersistableDoc(changed));
		}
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
