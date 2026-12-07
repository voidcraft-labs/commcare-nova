/**
 * The `holdPlacements` reducer: writes each entry's held slot, in order, and
 * computes nothing. A case operation's hold is its `placement`, an own
 * close's is `Form.ownClosePlacement`, a query repeat's is the repeat's
 * `placement`, a menu's kind is `Module.heldKind`, an adopted basic form's case settings
 * slot for its starting values is `Form.heldBasicOpening`; `null` deletes the key. Target admission
 * (`mutationTargetAdmission.ts`) refuses an entry whose target is missing,
 * so a target the reducer cannot find is a stale replay and is left alone.
 */

import type { Draft } from "immer";
import { deepEqual } from "@/lib/doc/deepEqual";
import type { BlueprintDoc, Mutation } from "@/lib/doc/types";
import { ownRecordValue } from "@/lib/domain";
import { recordWithoutKey, recordWithValue } from "@/lib/domain/records";

type HoldPlacementsMutation = Extract<Mutation, { kind: "holdPlacements" }>;

export function applyHoldPlacements(
	draft: Draft<BlueprintDoc>,
	mutation: HoldPlacementsMutation,
): void {
	for (const hold of mutation.holds) {
		switch (hold.target) {
			case "case-operation": {
				const form = ownRecordValue(draft.forms, hold.formUuid);
				const operation = form?.caseOperations?.find(
					(op) => op.uuid === hold.operationUuid,
				);
				if (operation === undefined) break;
				if (hold.placement === null) delete operation.placement;
				else operation.placement = hold.placement;
				break;
			}
			case "form-selection": {
				const form = ownRecordValue(draft.forms, hold.formUuid);
				if (!form) break;
				if (hold.placement)
					form.heldSelectionTags = recordWithValue(
						form.heldSelectionTags,
						hold.selectionUuid,
						hold.placement.tag,
					);
				else if (form.heldSelectionTags) {
					const tags = recordWithoutKey(
						form.heldSelectionTags,
						hold.selectionUuid,
					);
					if (Object.keys(tags).length) form.heldSelectionTags = tags;
					else delete form.heldSelectionTags;
				}
				break;
			}
			case "own-close": {
				const form = ownRecordValue(draft.forms, hold.formUuid);
				if (form === undefined) break;
				if (hold.placement === null) delete form.ownClosePlacement;
				else form.ownClosePlacement = hold.placement;
				break;
			}
			case "query-repeat": {
				const field = ownRecordValue(draft.fields, hold.fieldUuid);
				if (
					field === undefined ||
					field.kind !== "repeat" ||
					field.repeat_mode !== "query_bound"
				)
					break;
				if (hold.placement === null) delete field.placement;
				else field.placement = hold.placement;
				break;
			}
			case "integer-starting-value": {
				const field = ownRecordValue(draft.fields, hold.fieldUuid);
				if (field?.kind !== "int") break;
				if (hold.placement === null) delete field.heldStartingValue;
				else if (deepEqual(field.default_value, hold.placement.value))
					field.heldStartingValue = true;
				break;
			}
			case "module-kind": {
				const module = ownRecordValue(draft.modules, hold.moduleUuid);
				if (module === undefined) break;
				if (hold.placement === null) delete module.heldKind;
				else module.heldKind = hold.placement;
				break;
			}
			case "case-change-groups": {
				const form = ownRecordValue(draft.forms, hold.formUuid);
				if (form === undefined) break;
				if (hold.placement === null) delete form.caseChangeGroups;
				else form.caseChangeGroups = hold.placement.positions;
				break;
			}
			case "basic-opening": {
				const form = ownRecordValue(draft.forms, hold.formUuid);
				if (form === undefined) break;
				if (hold.placement === null) delete form.heldBasicOpening;
				else form.heldBasicOpening = hold.placement;
				break;
			}
		}
	}
}
