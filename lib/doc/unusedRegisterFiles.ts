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

/** A hidden button can still supply a file to another language or a return
 * to another list. Only the setting omitted from the build is unused. */
function unusedSetting(doc: Source, uuid: Uuid): Saved | undefined {
	const module = doc.modules[uuid];
	const saved = module?.dormantRegistrationMedia;
	if (
		saved &&
		Object.hasOwn(doc.forms, saved.formUuid) &&
		!dormantRegistrationMedia(module, doc.forms)
	)
		return saved;
}

function hasFiles(saved: Saved): boolean {
	return Object.values(saved.filesByCode).some(
		(files) => files.icon !== undefined || files.audioLabel !== undefined,
	);
}

export function removeUnusedRegisterFiles(
	doc: Source,
	uuid: Uuid,
): Update | undefined {
	const saved = unusedSetting(doc, uuid);
	if (!saved || !hasFiles(saved)) return;
	return {
		kind: "updateModule",
		uuid,
		patch: {},
		unusedRegisterFiles: { operation: "remove", saved },
	};
}

/** Admission and replay compare the same menu, form, return and files.
 * Undo only fills the empty map left by removal. Neither direction replaces
 * a peer's files or recreates a setting lost with its form. */
export function registerFilesAfterChange(
	doc: Source,
	uuid: Uuid,
	{ operation, saved }: NonNullable<Update["unusedRegisterFiles"]>,
): Saved["filesByCode"] | undefined {
	const current = unusedSetting(doc, uuid);
	if (!current || !hasFiles(saved)) return;
	const remove = operation === "remove";
	const expected = remove ? saved : { ...saved, filesByCode: {} };
	if (!deepEqual(current, expected)) return;
	return remove ? {} : saved.filesByCode;
}
