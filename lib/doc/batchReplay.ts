import type { AdmittedMutationBatch } from "./mutationAdmission";
import { appliedBatch, type TargetGuard } from "./mutations";
import type { BlueprintDoc } from "./types";
import {
	guardsRegisterFiles,
	missingRegisterForm,
	registerTargetChanged,
} from "./unusedRegisterFiles";

/** A peer changed the setting a pending edit expects. Let the server
 * resolve the whole batch before showing any of its other changes. */
export class RegisterFilesChanged extends Error {}

const checkRegisterFiles: TargetGuard = (current, mutation) => {
	if (registerTargetChanged(current, mutation))
		throw new RegisterFilesChanged();
};

// A history entry can keep a command alive for a long time. Never let that
// retain whole documents. Losing an intermediate version just costs a replay.
const applications = new WeakMap<
	AdmittedMutationBatch,
	{ before: WeakRef<BlueprintDoc>; after: WeakRef<BlueprintDoc> }
>();

/** Only for an actual reduction or the candidate the gate handed the store.
 * A remote commitDoc carries the cause of a refold, not this proof. */
export function rememberApplication(
	before: BlueprintDoc,
	batch: AdmittedMutationBatch,
	after: BlueprintDoc,
): void {
	applications.set(batch, {
		before: new WeakRef(before),
		after: new WeakRef(after),
	});
}

/** Replay only. Admission and the gate always judge the original commands. */
export function replayBatch(
	before: BlueprintDoc,
	batch: AdmittedMutationBatch,
): BlueprintDoc {
	const held = applications.get(batch);
	if (held?.before.deref() === before) {
		const after = held.after.deref();
		if (after) return after;
	}
	const after = appliedBatch(
		before,
		batch,
		batch.some(guardsRegisterFiles) ? checkRegisterFiles : undefined,
	).doc;
	if (missingRegisterForm(after, batch)) throw new RegisterFilesChanged();
	rememberApplication(before, batch, after);
	return after;
}
