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
