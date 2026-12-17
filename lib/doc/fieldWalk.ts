/**
 * Doc-walking utilities over `BlueprintDoc`.
 *
 * The doc stores everything flat — modules, forms, and fields keyed by
 * uuid — with structural order tracked separately (`doc.moduleOrder`,
 * `doc.formOrder[moduleUuid]`, `doc.fieldOrder[parentUuid]`). Most
 * callers that need "the forms in canonical order" or "the fields under
 * this container" don't want to assemble that shape themselves. Those
 * patterns live here so the agent, prompt renderer, and
 * CommCare-adjacent helpers don't reinvent them.
 *
 * Everything here is pure: takes a doc, returns derived data. No
 * mutations, no dependencies on the store's hooks.
 */

import type { BlueprintDoc, Field, Uuid } from "@/lib/domain";
import { isContainer, ownRecordValue } from "@/lib/domain";
import {
	descendantFieldUuids,
	fieldWalkOf,
	orderedFieldUuids,
	visitHeldFields,
} from "@/lib/domain/fieldWalk";
import {
	type ExpressionSlotValue,
	expressionSlotValues,
} from "@/lib/domain/referenceSlots";

export { descendantFieldUuids, orderedFieldUuids };

/**
 * The membership arrays (`moduleOrder` / `formOrder[m]` / `fieldOrder[p]`) ARE
 * the sequence — display, wire, preview, and SA order all read them directly.
 * There is nothing to sort and no key to compare, so these helpers are
 * just a copy: they exist to name the intent at the call site, and so that
 * "the forms of this module, in order" has one spelling instead of thirty.
 */
export function orderedModuleUuids(doc: BlueprintDoc): Uuid[] {
	return [...doc.moduleOrder];
}

export function orderedFormUuids(doc: BlueprintDoc, moduleUuid: Uuid): Uuid[] {
	return [...(ownRecordValue(doc.formOrder, moduleUuid) ?? [])];
}

/** Every expression a form carries: its own slots (its Connect block, case
 * operations and after-submit links among them), then each field's beneath
 * it, in document order. */
export function formExpressionSlotValues(
	doc: BlueprintDoc,
	formUuid: Uuid,
): ExpressionSlotValue[] {
	return [
		...expressionSlotValues(doc, { entity: "form", uuid: formUuid }),
		...[...descendantFieldUuids(doc, formUuid)].flatMap((uuid) =>
			expressionSlotValues(doc, { entity: "field", uuid }),
		),
	];
}

/**
 * One form's identity in canonical (module-then-form) order, alongside
 * its module's display name. The shape callers want when they walk the
 * whole app form-by-form (Connect-defaults derivation, suite emission
 * scaffolding, etc.). Module name is included because the most common
 * use of this iteration also needs a human-readable scope label, and a
 * second `doc.modules[moduleUuid]` lookup at every call site is
 * boilerplate.
 */
interface FormIterEntry {
	moduleUuid: Uuid;
	moduleName: string;
	formUuid: Uuid;
}

/**
 * Iterate every form in the doc in canonical (module-then-form) order.
 * Defensive against a doc whose `moduleOrder` references a stale uuid:
 * the missing-module case yields an empty `moduleName` so the caller can
 * still emit / log against the form uuid without crashing.
 */
export function* iterForms(doc: BlueprintDoc): Generator<FormIterEntry> {
	for (const moduleUuid of orderedModuleUuids(doc)) {
		const moduleName = ownRecordValue(doc.modules, moduleUuid)?.name ?? "";
		for (const formUuid of orderedFormUuids(doc, moduleUuid)) {
			yield { moduleUuid, moduleName, formUuid };
		}
	}
}

/**
 * Count every field recursively under `parentUuid` (DFS, containers
 * included in the count). The parent itself is NOT counted — the count
 * is of the subtree's contents.
 *
 * Safe against dangling uuids in `fieldOrder`: entries whose field has
 * been removed are skipped rather than throwing.
 */
export function countFieldsUnder(doc: BlueprintDoc, parentUuid: Uuid): number {
	let total = 0;
	const stack: Uuid[] = [...(ownRecordValue(doc.fieldOrder, parentUuid) ?? [])];
	while (stack.length > 0) {
		const uuid = stack.pop();
		if (uuid === undefined) continue;
		const field = ownRecordValue(doc.fields, uuid);
		if (!field) continue;
		total++;
		if (isContainer(field)) {
			for (const c of ownRecordValue(doc.fieldOrder, uuid) ?? []) stack.push(c);
		}
	}
	return total;
}

/**
 * A `Field` augmented with its ordered children. Only container kinds
 * (group, repeat) carry a `children` key; leaf fields have no such
 * property (intentionally absent rather than an empty array, so
 * `"children" in field` is a reliable container discriminant).
 */
export type FieldWithChildren = Field & {
	children?: FieldWithChildren[];
};

/**
 * Recursively assemble the ordered field tree under `parentUuid`.
 * Walks `doc.fieldOrder[parentUuid]` in order, descending into
 * containers. Entries whose uuid doesn't resolve to a field (stale
 * order arrays from partial reducer runs) are skipped rather than
 * crashing the walk.
 *
 * Returns an empty array for a parent with no children OR no order
 * entry at all.
 */
export function buildFieldTree(
	doc: BlueprintDoc,
	parentUuid: Uuid,
): FieldWithChildren[] {
	const out: FieldWithChildren[] = [];
	const groups = new Map<Uuid, FieldWithChildren>();
	visitHeldFields(
		parentUuid,
		doc.fields,
		doc.fieldOrder,
		fieldWalkOf(doc.fieldOrder, parentUuid),
		(uuid, parent, field) => {
			const group = groups.get(parent);
			if (group) group.children ??= [];
			const list = group?.children ?? out;
			if (!isContainer(field)) {
				list.push(field);
				return false;
			}
			const node = { ...field };
			list.push(node);
			groups.set(uuid, node);
			return true;
		},
	);
	return out;
}
