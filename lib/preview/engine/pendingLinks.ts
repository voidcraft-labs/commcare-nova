import "server-only";
import {
	entrySelectionDatumSources,
	formLinkProjectionContext,
} from "@/lib/commcare/formLinkProjection";
import {
	type BlueprintDoc,
	type FormLinkEntry,
	resolveFormLinkTarget,
	type Uuid,
} from "@/lib/domain";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	type AfterSubmitFrameChoice,
	type FormLinkEvaluationInput,
	frameChoiceEntry,
	projectTargetCaseSelections,
} from "./formLinkEvaluation";
import type { FormOpeningProjection } from "./formOpeningSnapshot";

/** Only an entry capable of pushing more than one frame can leave an
 * earlier destination on the Android stack. */
export function canQueueLinks(doc: BlueprintDoc): boolean {
	return Object.values(doc.forms).some(
		(form) => form.formLinks && (form.formLinks.length > 1 || form.otherwise),
	);
}

function entryPath(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	formUuid: Uuid,
	held: (id: string) => readonly string[] | undefined,
) {
	const cases = [];
	for (const source of entrySelectionDatumSources(
		doc,
		formLinkProjectionContext(doc, { entryMetadataOnly: true }),
		moduleUuid,
		formUuid,
	)) {
		const caseIds = held(source.id);
		if (!caseIds) return;
		cases.push({ datum: source.id, module: source.moduleUuid, caseIds });
	}
	// The same list can supply two independent choices. Keep every
	// datum in physical order even when its menu or value repeats.
	return canonicalJsonDigest({ moduleUuid, formUuid, cases });
}

/** Preserve the path the signed entry actually took. A form can have
 * several selected cases, even when it has no primary of its own. */
export function openingPathDigest(
	doc: BlueprintDoc,
	menu: Uuid,
	form: Uuid,
	opening: FormOpeningProjection,
) {
	return entryPath(doc, menu, form, (id) => {
		const chosen = opening.selectedCases?.[id];
		if (chosen) return chosen;
		const value = opening.sessionData[id];
		return value === undefined ? undefined : value ? [value] : [];
	});
}

interface Dispatch {
	readonly input: FormLinkEvaluationInput & { readonly routeMenuUuid: Uuid };
	readonly frames: readonly AfterSubmitFrameChoice[];
}

/** Read the device's receipts newest first. Each intervening submission
 * must account for exactly the next frame, including the cases it held.
 * A nested submission can push its own frames above earlier ones. If a
 * landing doesn't match, Core discards everything underneath it.
 *
 * A form command ends its landing path, so prefix compatibility is exact
 * equality here. A menu alone cannot prove which command was submitted. */
export async function pendingFormLink<
	T extends { readonly openingPathDigest: string | null },
>(
	doc: BlueprintDoc,
	journal: AsyncIterable<T>,
	dispatch: (receipt: T) => Dispatch | undefined,
): Promise<{ receipt: T; entry: FormLinkEntry } | undefined> {
	const later: (Dispatch & { path: string })[] = [];
	for await (const receipt of journal) {
		const step = dispatch(receipt);
		if (!step) return;
		const { input, frames } = step;
		if (!later.length && frames.length) return;
		for (let index = frames.length - 1; index >= 0; index--) {
			const entry = frameChoiceEntry(frames[index]);
			if (!entry) return;
			const following = later.pop();
			if (!following) return { receipt, entry };
			const target = resolveFormLinkTarget(
				doc,
				input.formUuid,
				entry.link.target,
				input.routeMenuUuid,
			);
			if (
				target?.type !== "form" ||
				target.formUuid !== following.input.formUuid ||
				target.moduleUuid !== following.input.routeMenuUuid
			)
				return;
			const cases = projectTargetCaseSelections(input, input.formUuid, entry);
			if (cases.some(({ caseId }) => !caseId)) return;
			const landing = canonicalJsonDigest({
				moduleUuid: target.moduleUuid,
				formUuid: target.formUuid,
				cases: cases.map(({ datumId, moduleUuid, caseId }) => ({
					datum: datumId,
					module: moduleUuid,
					caseIds: [caseId],
				})),
			});
			if (landing !== following.path) return;
		}
		const path =
			receipt.openingPathDigest ??
			entryPath(doc, input.routeMenuUuid, input.formUuid, (id) => {
				const held = input.sessionDatums.get(id);
				return held?.value ? [held.value] : undefined;
			});
		if (!path) return;
		later.push({ ...step, path });
	}
}
