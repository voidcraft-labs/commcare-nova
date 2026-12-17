import type { Draft } from "immer";
import { z } from "zod";
import type { BlueprintDocShape } from "@/lib/domain";
import {
	formCaseSelections,
	ownFormSelectionIndex,
	resolveExplicitSelections,
} from "@/lib/domain/advancedEntryDatums";
import {
	type ComputedEntryValue,
	computedEntryValueSchema,
	type FormCaseSelection,
	formCaseSelectionSchema,
	replacementFormSelection,
	sharedEntryValues,
} from "@/lib/domain/formEntryCases";
import { openingAssignmentPosition } from "@/lib/domain/formOpeningAssignments";
import {
	type FormOpeningAssignment,
	formOpeningAssignmentSchema,
} from "@/lib/domain/forms";
import { settledCopyOf } from "@/lib/domain/settled";
import { type Uuid, uuidSchema } from "@/lib/domain/uuid";
import { spliceEntryAfter } from "./mutations/sequence";

const after = uuidSchema.nullable();
export const formEntrySharedOperations = [
	z.strictObject({
		operation: z.literal("edit-assignment"),
		uuid: uuidSchema,
		value: formOpeningAssignmentSchema.omit({ uuid: true }),
	}),
	z.strictObject({
		operation: z.literal("remove-assignment"),
		uuid: uuidSchema,
	}),
	z.strictObject({
		operation: z.literal("move-assignment"),
		uuid: uuidSchema,
		after,
	}),

	z.strictObject({ operation: z.literal("use-form-choices") }),
	z.strictObject({
		operation: z.literal("change-shared-form"),
		parentFormUuid: uuidSchema,
	}),
	z.strictObject({
		operation: z.literal("restore-shared-choice"),
		uuid: uuidSchema,
		after: after.optional(),
	}),
	z.strictObject({ operation: z.literal("use-menu-choices") }),
	z.strictObject({ operation: z.literal("remove-choice"), uuid: uuidSchema }),
	z.strictObject({
		operation: z.literal("move-choice"),
		uuid: uuidSchema,
		after,
	}),
	z.strictObject({
		operation: z.literal("edit-value"),
		uuid: uuidSchema,
		patch: computedEntryValueSchema.omit({ uuid: true }).partial(),
	}),
	z.strictObject({ operation: z.literal("remove-value"), uuid: uuidSchema }),
	z.strictObject({
		operation: z.literal("move-value"),
		uuid: uuidSchema,
		after,
	}),
] as const;
export const formEntryChangeSchema = z.discriminatedUnion("operation", [
	...formEntrySharedOperations,
	z.strictObject({
		operation: z.literal("add-assignment"),
		value: formOpeningAssignmentSchema,
		after: after.optional(),
	}),
	z.strictObject({
		operation: z.literal("add-choice"),
		value: formCaseSelectionSchema,
		after: after.optional(),
	}),
	z.strictObject({
		operation: z.literal("edit-choice"),
		uuid: uuidSchema,
		patch: formCaseSelectionSchema.omit({ uuid: true }).partial().extend({
			automaticDetailsMenu:
				formCaseSelectionSchema.shape.automaticDetailsMenu.nullable(),
		}),
	}),
	z.strictObject({
		operation: z.literal("add-value"),
		value: computedEntryValueSchema,
		after: after.optional(),
	}),
]);
export type FormEntryChange = z.infer<typeof formEntryChangeSchema>;

/** Read stored rows directly, including shared overrides. Only the first
 * materialization of implicit menu choices needs generated tags and links.
 * The snapshot belongs to this read and cannot outlive a draft write. */
export function currentCaseSelections(
	draft: Draft<BlueprintDocShape>,
	formUuid: Uuid,
	parentRows: (uuid: Uuid) => readonly FormCaseSelection[] = (parent) =>
		draft.forms[parent]?.caseSelections ??
		formCaseSelections(settledCopyOf(draft), parent),
): readonly FormCaseSelection[] {
	return (
		resolveExplicitSelections(draft, formUuid, parentRows) ??
		formCaseSelections(settledCopyOf(draft), formUuid)
	);
}

/** Each command touches one position or the named properties of one supply.
 * Replaying an update to a retired target leaves the remaining collection alone. */
export function applyFormEntryChange(
	draft: Draft<BlueprintDocShape>,
	formUuid: Uuid,
	change: FormEntryChange,
): void {
	const form = draft.forms[formUuid];
	if (!form) return;
	// Each command reads one set of choices before writing it. A change
	// of parent first installs the new parent, then asks for its rows.
	let parentChoices: readonly FormCaseSelection[] | undefined;
	const parentRows = () =>
		(parentChoices ??= form.shadowOf
			? currentCaseSelections(draft, form.shadowOf.form)
			: []);
	let resolved: FormCaseSelection[] | undefined;
	const choices = () =>
		(resolved ??= form.caseSelections ?? [
			...currentCaseSelections(draft, formUuid, parentRows),
		]);
	const saveChoices = (rows: FormCaseSelection[]) => {
		if (!form.shadowOf) {
			form.caseSelections = rows;
			return;
		}
		const parents = new Set(parentRows().map((row) => row.uuid));
		form.shadowOf.selections = rows.map((row) =>
			parents.has(row.uuid)
				? replacementFormSelection(row)
				: { kind: "add", ...row },
		);
	};
	const values = (): ComputedEntryValue[] => form.computedDatums ?? [];
	switch (change.operation) {
		case "add-assignment": {
			const rows = form.openingAssignments ?? [];
			if (!rows.some((row) => row.uuid === change.value.uuid))
				form.openingAssignments = spliceEntryAfter(
					rows,
					structuredClone(change.value),
					change.after,
				);
			return;
		}
		case "edit-assignment": {
			const rows = form.openingAssignments;
			const before = rows?.find((row) => row.uuid === change.uuid);
			if (!rows || !before) return;
			const edited = { ...structuredClone(change.value), uuid: before.uuid };
			const own = ownFormSelectionIndex(draft, formUuid);
			const rankOf = (source: FormOpeningAssignment["source"]) =>
				openingAssignmentPosition(choices(), own, source).rank;
			const rank = rankOf(edited.source);
			if (rank === rankOf(before.source)) {
				form.openingAssignments = rows.map((row) =>
					row.uuid === change.uuid ? edited : row,
				);
				return;
			}
			// A value now read from another record joins that record's values, as
			// a new one does: after the last value whose record comes no later.
			const others = rows.filter((row) => row.uuid !== change.uuid);
			const preceding = others.findLast((row) => rankOf(row.source) <= rank);
			form.openingAssignments = spliceEntryAfter(
				others,
				edited,
				preceding?.uuid ?? null,
			);
			return;
		}
		case "remove-assignment": {
			const remaining = form.openingAssignments?.filter(
				(row) => row.uuid !== change.uuid,
			);
			if (remaining?.length) form.openingAssignments = remaining;
			else {
				delete form.openingAssignments;
				delete form.heldBasicOpening;
				delete form.heldOpeningOrder;
			}
			return;
		}
		case "move-assignment": {
			const rows = form.openingAssignments ?? [];
			const row = rows.find((row) => row.uuid === change.uuid);
			if (row)
				form.openingAssignments = spliceEntryAfter(rows, row, change.after);
			return;
		}
		case "use-form-choices":
			if (!form.shadowOf) form.caseSelections ??= choices();
			return;
		case "change-shared-form": {
			if (!form.shadowOf || change.parentFormUuid === form.shadowOf.form)
				return;
			const parent = draft.forms[change.parentFormUuid];
			const extras = form.shadowOf.selections.filter(
				(row) => row.kind === "add",
			);
			if (parent && !parent.shadowOf) {
				form.type = parent.type;
				const computed = sharedEntryValues(
					parent,
					formUuid,
					form.computedDatums,
				);
				if (computed.length) form.computedDatums = computed;
			}
			form.shadowOf = { form: change.parentFormUuid, selections: [] };
			form.shadowOf.selections = [
				...parentRows().map(replacementFormSelection),
				...extras,
			];
			return;
		}
		case "restore-shared-choice": {
			const row = parentRows().find((row) => row.uuid === change.uuid);
			if (row && !choices().some((held) => held.uuid === row.uuid))
				saveChoices(spliceEntryAfter(choices(), row, change.after));
			return;
		}
		case "use-menu-choices":
			if (form.shadowOf) return;
			delete form.caseSelections;
			return;
		case "add-choice":
			if (choices().some((row) => row.uuid === change.value.uuid)) return;
			saveChoices(
				spliceEntryAfter(
					choices(),
					structuredClone(change.value),
					change.after,
				),
			);
			return;
		case "edit-choice":
			saveChoices(
				choices().map((row) => {
					if (row.uuid !== change.uuid) return row;
					const { automaticDetailsMenu, ...patch } = structuredClone(
						change.patch,
					);
					const updated = { ...row, ...patch };
					if (automaticDetailsMenu === null)
						delete updated.automaticDetailsMenu;
					else if (automaticDetailsMenu !== undefined)
						updated.automaticDetailsMenu = automaticDetailsMenu;
					return updated;
				}),
			);
			return;
		case "remove-choice":
			saveChoices(choices().filter((row) => row.uuid !== change.uuid));
			return;
		case "move-choice": {
			const list = choices();
			const row = list.find((item) => item.uuid === change.uuid);
			if (row) saveChoices(spliceEntryAfter(list, row, change.after));
			return;
		}
		case "add-value":
			if (values().some((row) => row.uuid === change.value.uuid)) return;
			form.computedDatums = spliceEntryAfter(
				values(),
				structuredClone(change.value),
				change.after,
			);
			return;
		case "edit-value": {
			const row = form.computedDatums?.find(
				(item) => item.uuid === change.uuid,
			);
			if (row) Object.assign(row, structuredClone(change.patch));
			return;
		}
		case "remove-value": {
			const remaining = values().filter((row) => row.uuid !== change.uuid);
			if (remaining.length) form.computedDatums = remaining;
			else delete form.computedDatums;
			return;
		}
		case "move-value": {
			const list = values();
			const row = list.find((item) => item.uuid === change.uuid);
			if (row) form.computedDatums = spliceEntryAfter(list, row, change.after);
			return;
		}
	}
}
