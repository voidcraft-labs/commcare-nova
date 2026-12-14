import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { produce } from "immer";
import { deepEqual } from "@/lib/doc/deepEqual";
import {
	type LookupValidationContext,
	lookupTypeIndex,
} from "@/lib/doc/lookupReferences";
import {
	type AdmittedMutationBatch,
	admitMutationBatch,
	concatAdmittedMutationBatches,
} from "@/lib/doc/mutationAdmission";
import { applyMutations } from "@/lib/doc/mutations";
import { findContainingForm } from "@/lib/doc/mutations/helpers";
import type { BlueprintDoc, Mutation, Uuid } from "@/lib/doc/types";
import {
	openingDayInputs,
	openingDayWriteNeedsMark,
} from "@/lib/domain/caseWriteMark";
import { descendantFieldUuids } from "@/lib/domain/fieldWalk";
import {
	type CaseWriteKey,
	caseWriteKeyOf,
	sameCaseWriteKey,
} from "@/lib/domain/forms";
import { CASE_OPENED_DAY_PROPERTY } from "@/lib/domain/standardCaseProperties";
import { canonicalJsonText } from "@/lib/utils/canonicalJsonText";

/** The value a write saves, including the Hidden Values that supply it.
 * A condition on the write does not change its assignment. */
export function openingAssignment(
	doc: BlueprintDoc,
	form: Uuid,
	operation: Uuid,
	key: CaseWriteKey,
) {
	const write = doc.forms[form]?.caseOperations
		?.find((op) => op.uuid === operation)
		?.writes?.find((candidate) => sameCaseWriteKey(candidate, key));
	if (!write) return;
	const { sources, fields } = openingDayInputs(doc, write.value);
	// A starting answer can capture a calculation before or after the
	// source receives its own starting answer. Bind only the relative
	// order of the inputs, so moving unrelated questions is harmless.
	const starts = sources.some((field) => field.default_value !== undefined)
		? [...descendantFieldUuids(doc, form)].flatMap((uuid) => {
				if (!fields.has(uuid)) return [];
				const field = doc.fields[uuid];
				return "default_value" in field && field.default_value !== undefined
					? [{ uuid, value: field.default_value }]
					: [];
			})
		: undefined;
	const loads = doc.forms[form].openingAssignments?.filter(({ field }) =>
		fields.has(field),
	);
	return {
		value: write.value,
		sources,
		starts,
		loads: loads?.length ? loads : undefined,
	};
}

interface OpeningDayRestore {
	readonly form: Uuid;
	readonly operation: Uuid;
	readonly key: CaseWriteKey;
	readonly assignment: NonNullable<ReturnType<typeof openingAssignment>>;
}

/** One digest on the browser and the authoritative save. An edit in
 * another tab can land between the local Undo and its autosave. */
export function openingAssignmentDigest(
	assignment: OpeningDayRestore["assignment"],
): string {
	const digest = sha256.create();
	digest.update(new TextEncoder().encode(canonicalJsonText(assignment)));
	return bytesToHex(digest.digest());
}

/** Older saves could leave a Hidden Value reading a Text column unmarked.
 * Remember only assignments this edit replaces or removes. A change in
 * starting-answer order can change the submitted value with no formula edit. */
export function openingDayRestores(
	before: BlueprintDoc,
	after: BlueprintDoc,
	inverse: AdmittedMutationBatch,
	context: LookupValidationContext | undefined,
): readonly OpeningDayRestore[] | undefined {
	if (context?.kind !== "available" || context.definitions.length === 0) return;
	const forms = new Set<Uuid>();
	for (const mutation of inverse) {
		if (mutation.kind === "addForm") forms.add(mutation.form.uuid);
		else if (mutation.kind === "updateForm") forms.add(mutation.uuid);
		else if (
			mutation.kind === "addField" ||
			mutation.kind === "removeField" ||
			mutation.kind === "moveField" ||
			mutation.kind === "convertField" ||
			(mutation.kind === "updateField" &&
				("calculate" in mutation.patch ||
					"default_value" in mutation.patch ||
					"answerType" in mutation.patch ||
					"repeat_count" in mutation.patch ||
					"repeat_mode" in mutation.patch))
		) {
			const field =
				mutation.kind === "addField" ? mutation.field.uuid : mutation.uuid;
			const form = findContainingForm(
				mutation.kind === "removeField" ? after : before,
				field,
			);
			if (form) forms.add(form);
		}
	}
	const restores: OpeningDayRestore[] = [];
	let types: ReturnType<typeof lookupTypeIndex> | undefined;
	for (const form of forms) {
		for (const operation of before.forms[form]?.caseOperations ?? []) {
			for (const write of operation.writes ?? []) {
				if (write.reservedName || write.property !== CASE_OPENED_DAY_PROPERTY)
					continue;
				const inputs = openingDayInputs(before, write.value);
				if (!inputs.indirect) continue;
				const key = caseWriteKeyOf(write);
				const assignment = openingAssignment(before, form, operation.uuid, key);
				if (!assignment) continue;
				const unchanged = deepEqual(
					assignment,
					openingAssignment(after, form, operation.uuid, key),
				);
				if (
					unchanged &&
					before.fields === after.fields &&
					before.fieldOrder === after.fieldOrder &&
					before.forms[form]?.openingAssignments ===
						after.forms[form]?.openingAssignments
				)
					continue;
				types ??= lookupTypeIndex(context);
				if (!openingDayWriteNeedsMark(before, form, operation, write, types))
					continue;
				if (unchanged) {
					const next = after.forms[form]?.caseOperations?.find(
						(op) => op.uuid === operation.uuid,
					);
					const saved = next?.writes?.find((one) => sameCaseWriteKey(one, key));
					if (
						next &&
						saved &&
						openingDayWriteNeedsMark(after, form, next, saved, types)
					)
						continue;
				}
				restores.push({ form, operation: operation.uuid, key, assignment });
			}
		}
	}
	return restores.length ? restores : undefined;
}

/** Only these rare inverses need a projection. A peer may have removed
 * the write or changed a source in the meantime. The ordinary gate still
 * checks the restored assignment against the current Project columns. */
export function restoreOpeningDays(
	doc: BlueprintDoc,
	inverse: AdmittedMutationBatch,
	restores: readonly OpeningDayRestore[],
): AdmittedMutationBatch {
	const restored = produce(doc, (draft) => {
		applyMutations(draft, inverse);
	});
	const marks: Mutation[] = [];
	for (const { form, operation, key, assignment } of restores) {
		if (
			!deepEqual(assignment, openingAssignment(restored, form, operation, key))
		)
			continue;
		marks.push({
			kind: "updateForm",
			uuid: form,
			patch: {},
			caseOperationPatch: {
				operation: "update-write",
				uuid: operation,
				key,
				openingAssignmentDigest: openingAssignmentDigest(assignment),
				patch: { reservedName: "lookup" },
			},
		});
	}
	return marks.length
		? concatAdmittedMutationBatches(inverse, admitMutationBatch(marks))
		: inverse;
}
