import type { PersistableDoc } from "./blueprint";
import { ownRecordValue } from "./records";
import type { Uuid } from "./uuid";

/** The parent's membership array is the field sequence. */
export function orderedFieldUuids(
	doc: Pick<PersistableDoc, "fieldOrder">,
	parentUuid: Uuid,
): Uuid[] {
	return [...(ownRecordValue(doc.fieldOrder, parentUuid) ?? [])];
}

/**
 * Every field uuid under `parentUuid`, at any depth, containers included: a
 * uuid the order lists with no field record is not one. The one answer to
 * "does this form hold that field?", which the validator's close-condition
 * rule and the menu projection's buildability check both ask.
 */
export function descendantFieldUuids(
	doc: Pick<PersistableDoc, "fields" | "fieldOrder">,
	parentUuid: Uuid,
): Set<Uuid> {
	const uuids = new Set<Uuid>();
	const walk = (uuid: Uuid) => {
		for (const childUuid of orderedFieldUuids(doc, uuid)) {
			if (ownRecordValue(doc.fields, childUuid) === undefined) continue;
			uuids.add(childUuid);
			walk(childUuid);
		}
	};
	walk(parentUuid);
	return uuids;
}

/**
 * The one walk of a form's tree, the one a form's slice is made by
 * (`formSlice.ts`): from the form's own order entry, each uuid in order,
 * then everything under it where the order holds an entry for it. A uuid is
 * walked under an order entry whatever it is, a field with no record
 * included, so the walk reaches everything any walk of the form reads: a
 * walk that descends only into containers (`expression/formStructure.ts`,
 * `lib/doc/fieldWalk.ts::buildFieldTree`) or only into a field it holds
 * (`submissionLayout.ts`, `lib/preview/engine/fieldTree.ts`) reaches a part
 * of it. Each uuid is walked once, where an order first names it, so a uuid
 * two orders name, or an order that names its own ancestor, ends.
 *
 * `visit` receives each uuid before anything under it, and `order` is read
 * for a uuid only after `visit` has returned for it: a walk that fills
 * `order` as it goes reads what it filled.
 */
export function walkFormTree(
	order: Readonly<Record<string, readonly Uuid[]>>,
	formUuid: Uuid,
	visit: (uuid: Uuid, parent: Uuid) => void,
): void {
	const walked = new Set<Uuid>([formUuid]);
	const under = (parent: Uuid): void => {
		for (const uuid of ownRecordValue(order, parent) ?? []) {
			if (walked.has(uuid)) continue;
			walked.add(uuid);
			visit(uuid, parent);
			if (Object.hasOwn(order, uuid)) under(uuid);
		}
	};
	under(formUuid);
}
