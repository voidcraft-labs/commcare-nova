import "server-only";
import {
	type FormLinkProjectionContext,
	type FrameChild,
	type FrameDatum,
	formFrameChildren,
	formLinkProjectionContext,
	moduleFrameChildren,
	previousEntryFrameChildren,
	targetFrameChildren,
} from "@/lib/commcare/formLinkProjection";
import {
	type BlueprintDoc,
	type FormLinkEntry,
	menuScreenOf,
	type PostSubmitDestination,
	resolveFormLinkTarget,
	type Uuid,
} from "@/lib/domain";
import {
	type AfterSubmitFrameChoice,
	type FormLinkEvaluationInput,
	frameChoiceEntry,
	projectTargetCaseSelections,
} from "./formLinkEvaluation";

/** Only an entry capable of pushing more than one frame can leave an
 * earlier destination on the Android stack. */
export function canQueueLinks(doc: BlueprintDoc): boolean {
	return Object.values(doc.forms).some(
		(form) => form.formLinks && (form.formLinks.length > 1 || form.otherwise),
	);
}

interface Dispatch {
	readonly input: FormLinkEvaluationInput & { readonly routeMenuUuid: Uuid };
	readonly frames: readonly AfterSubmitFrameChoice[];
}

/** Only firstMenu pushes an empty frame. A Previous with no steps left
 * pushes nothing, so it consumes no later submission. */
function builtInFrame(
	ctx: FormLinkProjectionContext,
	input: Dispatch["input"],
	destination: PostSubmitDestination,
): readonly FrameChild[] | undefined {
	const { doc, routeMenuUuid: menu, formUuid } = input;
	switch (destination) {
		case "app_home":
			return;
		case "firstMenu":
			return [];
		case "previous": {
			const previous = previousEntryFrameChildren(doc, ctx, menu, formUuid);
			return previous.length ? previous : undefined;
		}
		case "module":
			return moduleFrameChildren(doc, ctx, menu);
		case "parentMenu": {
			// The module frame is the parent's frame followed by this
			// menu's command, when it has one. Keep the raw datum metadata.
			const parent = moduleFrameChildren(doc, ctx, menu);
			if (menuScreenOf(doc, menu).kind === "menu") parent.pop();
			return parent.length ? parent : undefined;
		}
	}
}

// A receipt proves scalar selections. It cannot reconstruct a query
// or a fresh calculation made while pushing this frame.
function scalarSelection(datum: FrameDatum): boolean {
	return datum.requiresSelection && !datum.query && datum.maximum === undefined;
}

/** Core's SessionFrame.isSnapshotIncompatible compares the popped steps
 * in order. A menu can supply different forms' first choice. Previous
 * can also keep a specific form command and only some of its choices.
 * Compare every physical datum, including repeated visits to one list. */
function beginsWithFrame(
	ctx: FormLinkProjectionContext,
	following: Dispatch["input"],
	frame: readonly FrameChild[],
	value: (id: string) => string | undefined,
): boolean {
	if (!frame.length) return true;
	const path = formFrameChildren(
		following.doc,
		ctx,
		following.routeMenuUuid,
		following.formUuid,
	);
	return frame.every((child, index) => {
		const step = path[index];
		if (child.type === "command")
			return step?.type === "command" && step.id === child.id;
		const { datum } = child;
		if (
			step?.type !== "datum" ||
			step.datum.id !== datum.id ||
			!scalarSelection(datum) ||
			!scalarSelection(step.datum)
		)
			return false;
		const expected = value(datum.id);
		return (
			!!expected && following.sessionDatums.get(datum.id)?.value === expected
		);
	});
}

/** Read the device's receipts newest first. Each intervening submission
 * must account for exactly the next frame, including the cases it held.
 * A nested submission can push its own frames above earlier ones. If a
 * landing doesn't match, Core discards everything underneath it. */
export async function pendingFormLink<T>(
	doc: BlueprintDoc,
	journal: AsyncIterable<T>,
	dispatch: (receipt: T) => Dispatch | undefined,
): Promise<{ receipt: T; entry: FormLinkEntry } | undefined> {
	const ctx = formLinkProjectionContext(doc, { entryMetadataOnly: true });
	const later: Dispatch["input"][] = [];
	for await (const receipt of journal) {
		const step = dispatch(receipt);
		if (!step) return;
		const { input, frames } = step;
		const tip = !later.length;
		for (let index = frames.length - 1; index >= 0; index--) {
			const choice = frames[index];
			if (choice.kind === "otherwise" || choice.kind === "post-submit") {
				const frame = builtInFrame(ctx, input, choice.destination);
				if (!frame) continue;
				const following = later.pop();
				if (
					!following ||
					!beginsWithFrame(
						ctx,
						following,
						frame,
						(id) => input.sessionDatums.get(id)?.value,
					)
				)
					return;
				continue;
			}
			if (tip) return;
			const entry = frameChoiceEntry(choice);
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
				!target ||
				(target.type === "form" &&
					(target.formUuid !== following.formUuid ||
						target.moduleUuid !== following.routeMenuUuid))
			)
				return;
			const cases = new Map(
				projectTargetCaseSelections(input, input.formUuid, entry).map(
					({ datumId, caseId }) => [datumId, caseId],
				),
			);
			const frame = targetFrameChildren(doc, ctx, target);
			if (!beginsWithFrame(ctx, following, frame, (id) => cases.get(id)))
				return;
		}
		later.push(input);
	}
}
