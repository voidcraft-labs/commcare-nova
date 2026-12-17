/**
 * The entities one mutation changes: every module, form, field, automation,
 * persona, organization level and place property whose record differs
 * between the document before the mutation and the document after it, or
 * that exists on one side only, and every module, form and group whose list
 * of children differs. Both documents come from one Immer `produce`, which
 * shares everything the mutation leaves alone, so a record or a list that
 * is the same object on both sides is unchanged.
 *
 * A move changes no record: the field that moves keeps its own, and so does
 * the form it moves within. What changes is the list its parent holds, so
 * the parent is what the move touches.
 */

import {
	automationsOf,
	type BlueprintDoc,
	locationPropertiesOf,
	organizationLevelsOf,
	personasOf,
	type Uuid,
} from "@/lib/domain";

const CARRIER_COLLECTIONS: readonly ((
	doc: BlueprintDoc,
) => Readonly<Record<string, unknown>>)[] = [
	(doc) => doc.modules,
	(doc) => doc.forms,
	(doc) => doc.fields,
	automationsOf,
	personasOf,
	organizationLevelsOf,
	locationPropertiesOf,
];

/** The lists of children a parent holds: a module's forms, and the fields
 *  of a form or a group. */
const CHILD_ORDERS: readonly ((
	doc: BlueprintDoc,
) => Readonly<Record<string, unknown>>)[] = [
	(doc) => doc.formOrder,
	(doc) => doc.fieldOrder,
];

export function changedCarriers(
	before: BlueprintDoc,
	after: BlueprintDoc,
): Uuid[] {
	const changed = new Set<Uuid>();
	for (const collection of CARRIER_COLLECTIONS) {
		const was = collection(before);
		const is = collection(after);
		if (was === is) continue;
		for (const uuid of new Set([...Object.keys(was), ...Object.keys(is)]))
			if (was[uuid] !== is[uuid]) changed.add(uuid as Uuid);
	}
	for (const order of CHILD_ORDERS) {
		const was = order(before);
		const is = order(after);
		if (was === is) continue;
		for (const parent of new Set([...Object.keys(was), ...Object.keys(is)]))
			if (was[parent] !== is[parent]) changed.add(parent as Uuid);
	}
	return [...changed];
}
