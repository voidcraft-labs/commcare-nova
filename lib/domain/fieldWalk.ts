import { partAnswerBy } from "./answers";
import type { PersistableDoc } from "./blueprint";
import type { Field } from "./fields";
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

type Order = Readonly<Record<string, readonly Uuid[]>>;

/** Preorder, including missing records. The first index after a branch
 * lets a reader skip it without looking up its descendants. */
export interface FieldWalk {
	readonly uuids: readonly Uuid[];
	readonly parents: readonly Uuid[];
	readonly ends: readonly number[];
	readonly repeated: boolean;
}

function walkFormTree(order: Order, root: Uuid): FieldWalk {
	const seen = new Set([root]);
	const uuids: Uuid[] = [];
	const parents: Uuid[] = [];
	const ends: number[] = [];
	let repeated = false;
	const under = (parent: Uuid) => {
		for (const uuid of ownRecordValue(order, parent) ?? []) {
			if (seen.has(uuid)) {
				repeated = true;
				continue;
			}
			seen.add(uuid);
			const index = uuids.length;
			uuids.push(uuid);
			parents.push(parent);
			if (Object.hasOwn(order, uuid)) under(uuid);
			ends[index] = uuids.length;
		}
	};
	under(root);
	return { uuids, parents, ends, repeated };
}

/** Also serves callers holding just the records (including translated Preview). */
export const fieldWalkOf = partAnswerBy(
	"field preorder",
	(root: Uuid) => root,
	(order: Order, root) => walkFormTree(order, root),
);

/** Return true to descend. A repeated uuid may first occur under a branch
 * the reader skips. Only on that malformed input follow the actual edges,
 * preserving duplicate siblings for tree builders and stopping cycles. */
export function visitHeldFields(
	root: Uuid,
	fields: Readonly<Record<string, Field>>,
	order: Order,
	walk: FieldWalk,
	visit: (uuid: Uuid, parent: Uuid, field: Field) => boolean,
) {
	if (walk.repeated) {
		const active = new Set<Uuid>([root]);
		const under = (parent: Uuid) => {
			for (const uuid of ownRecordValue(order, parent) ?? []) {
				const field = ownRecordValue(fields, uuid);
				if (
					field === undefined ||
					active.has(uuid) ||
					!visit(uuid, parent, field)
				)
					continue;
				active.add(uuid);
				under(uuid);
				active.delete(uuid);
			}
		};
		under(root);
		return;
	}
	for (let i = 0; i < walk.uuids.length; ) {
		const uuid = walk.uuids[i];
		const field = ownRecordValue(fields, uuid);
		i =
			field !== undefined && visit(uuid, walk.parents[i], field)
				? i + 1
				: walk.ends[i];
	}
}
