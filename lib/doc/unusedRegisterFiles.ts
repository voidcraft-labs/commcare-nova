import { deepEqual } from "@/lib/doc/deepEqual";
import type { Mutation } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	dormantRegistrationMedia,
	type Module,
	type Uuid,
} from "@/lib/domain";

type Source = Pick<BlueprintDoc, "modules" | "forms">;
type Saved = NonNullable<Module["dormantRegistrationMedia"]>;
type Update = Extract<Mutation, { kind: "updateModule" }>;

function emitted(doc: Source, uuid: Uuid): boolean {
	return dormantRegistrationMedia(doc.modules[uuid], doc.forms) !== undefined;
}

function matchingSetting(
	doc: Source,
	uuid: Uuid,
	expectEmitted: boolean,
): Saved | undefined {
	const saved = doc.modules[uuid]?.dormantRegistrationMedia;
	if (
		saved &&
		Object.hasOwn(doc.forms, saved.formUuid) &&
		emitted(doc, uuid) === expectEmitted
	)
		return saved;
}

function hasFiles(saved: Saved): boolean {
	return Object.values(saved.filesByCode).some(
		(files) => files.icon !== undefined || files.audioLabel !== undefined,
	);
}

export function guardsRegisterFiles(edit: Mutation): boolean {
	return (
		edit.kind === "updateModule" &&
		!!(edit.unusedRegisterFiles || edit.expectNoSavedRegister)
	);
}

/** The same precondition applies to a queued edit replayed over peer changes
 * and to the writer deciding it against the latest document. */
export function registerTargetChanged(doc: Source, edit: Mutation): boolean {
	if (edit.kind !== "updateModule") return false;
	if (edit.expectNoSavedRegister)
		return (
			!doc.modules[edit.uuid] ||
			!!doc.modules[edit.uuid].dormantRegistrationMedia
		);
	return (
		!!edit.unusedRegisterFiles &&
		!registerFilesAfterChange(doc, edit.uuid, edit.unusedRegisterFiles)
	);
}

/** A restored form's files can return on its host menu in an ordinary
 * patch. A whole menu can bring its setting back too. */
export function restoredRegisterMenu(edit: Mutation): Uuid | undefined {
	if (edit.kind === "addModule" && edit.module.dormantRegistrationMedia)
		return edit.module.uuid;
	if (
		edit.kind === "updateModule" &&
		(edit.unusedRegisterFiles?.operation === "restore" ||
			edit.patch.dormantRegistrationMedia)
	)
		return edit.uuid;
}

/** A form can be added after the menu that names it in the same batch.
 * Check the final document so Undo cannot strand the files if a peer
 * removed the form while the host menu was gone. */
export function missingRegisterForm(
	after: Source,
	edits: readonly Mutation[],
): boolean {
	return edits.some((edit) => {
		const menu = restoredRegisterMenu(edit);
		if (menu === undefined) return false;
		const saved = after.modules[menu]?.dormantRegistrationMedia;
		return saved !== undefined && !Object.hasOwn(after.forms, saved.formUuid);
	});
}

/** A peer can move a setting to another form, replace its links, or clear
 * them. A deletion in either direction needs an inverse that restores
 * only what it actually took away, even after a conflict replay. */
export function registerDeletionNeedsFreshInverse(
	before: BlueprintDoc,
	after: BlueprintDoc,
	step: readonly Mutation[],
	opposite: readonly Mutation[],
): boolean {
	if (
		!step.some(
			(edit) => edit.kind === "removeForm" || edit.kind === "removeModule",
		)
	)
		return false;
	if (opposite.some((edit) => restoredRegisterMenu(edit) !== undefined))
		return true;
	return (
		before.modules !== after.modules &&
		before.moduleOrder.some(
			(uuid) =>
				before.modules[uuid]?.dormantRegistrationMedia &&
				!after.modules[uuid]?.dormantRegistrationMedia,
		)
	);
}

/** A hidden button can still supply a file to another language or a return
 * to another list. Only the setting omitted from the build is unused. */
export function removeUnusedRegisterFiles(
	doc: Source,
	uuid: Uuid,
): Update | undefined {
	const saved = matchingSetting(doc, uuid, false);
	if (!saved || !hasFiles(saved)) return;
	return {
		kind: "updateModule",
		uuid,
		patch: {},
		unusedRegisterFiles: { operation: "remove", expectEmitted: false, saved },
	};
}

/** Admission and replay compare the same menu, form, return and files.
 * Undo only fills the empty map left by removal. Neither direction replaces
 * a peer's files or recreates a setting lost with its form. */
export function registerFilesAfterChange(
	doc: Source,
	uuid: Uuid,
	change: NonNullable<Update["unusedRegisterFiles"]>,
): Saved["filesByCode"] | undefined {
	const { operation, expectEmitted, saved } = change;
	const current = matchingSetting(doc, uuid, expectEmitted);
	if (!current || !hasFiles(saved)) return;
	const remove = operation === "remove";
	const expected = remove ? saved : { ...saved, filesByCode: {} };
	if (!deepEqual(current, expected)) return;
	return remove ? {} : saved.filesByCode;
}

/** Conflict replay can join a removal to other edits in one history step.
 * Check each net change against the starting state of its inverse. A menu
 * can have stopped using the files only briefly within the original step.
 * A removed form's cascade, or a removal and restore that cancel, has no
 * such change. The inverse enters fresh admission without the original
 * batch's non-enumerable serialization protectors. */
export function registerFileInverses(
	from: Source,
	to: Source,
	forward: readonly Mutation[],
): ReadonlyMap<Uuid, Update> {
	const inverses = new Map<Uuid, Update>();
	for (const edit of forward) {
		if (edit.kind !== "updateModule" || !edit.unusedRegisterFiles) continue;
		const { operation, saved } = edit.unusedRegisterFiles;
		const empty = { ...saved, filesByCode: {} };
		const restore = operation === "remove";
		if (
			!deepEqual(
				from.modules[edit.uuid]?.dormantRegistrationMedia,
				restore ? empty : saved,
			) ||
			!deepEqual(
				to.modules[edit.uuid]?.dormantRegistrationMedia,
				restore ? saved : empty,
			)
		)
			continue;
		inverses.set(edit.uuid, {
			kind: "updateModule",
			uuid: edit.uuid,
			patch: {},
			unusedRegisterFiles: {
				operation: restore ? "restore" : "remove",
				expectEmitted: emitted(from, edit.uuid),
				saved: structuredClone(saved),
			},
		});
	}
	return inverses;
}
