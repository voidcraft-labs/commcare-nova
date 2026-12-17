// lib/domain/formSlice.ts
//
// A form's own content as one object that keeps its identity through edits
// elsewhere in the app.
//
// `doc.fields` and `doc.fieldOrder` are records of the whole app, so an edit
// of one field replaces them, and an answer keyed by them is derived again for
// every form. A form's slice holds what is the form's own: its record, the
// field records of its tree, and the order arrays of its tree, each the very
// object the document holds. It is an answer of the table
// (`answers.ts::partSequenceAnswer`) keyed by those objects in walk order, so
// every document in which they are the same objects, in the same order, has
// the same slice. An edit of one form gives that form a new slice and leaves
// every other form's as it was, so an answer over a slice is derived again
// only for the form the edit touched.
//
// An answer over a slice takes the slice, and named primitives or document
// parts beside it, and never the document: what its derivation cannot reach
// it cannot read.

import {
	ABSENT_PART,
	type IdentityKey,
	partSequenceAnswer,
	partsAnswerWithLookup,
} from "./answers";
import type { Field } from "./fields";
import { type FieldWalk, fieldWalkOf } from "./fieldWalk";
import type { Form } from "./forms";
import { ownRecordValue } from "./records";
import { recordEditOf, recordKeyOf } from "./settled";
import type { Uuid } from "./uuid";

/**
 * A form's own content. Every object it holds is the document's own, and a
 * slice of a settled document is frozen all the way down. It holds nothing
 * of another form, of the module, or of the document.
 */
export interface FormSlice {
	readonly formUuid: Uuid;
	readonly form: Form;
	/** The record of each field the tree holds, by uuid. A uuid an order names
	 *  with no field record has no entry: it is absent, at its place in the
	 *  order that names it and in `tree`. */
	readonly fields: Readonly<Record<Uuid, Field>>;
	/** The order array of the form and of each uuid of its tree that has one,
	 *  by the uuid it orders. */
	readonly order: Readonly<Record<Uuid, readonly Uuid[]>>;
	/** Every uuid of the tree, absent ones included, in walk order: each
	 *  before everything under it (`fieldWalk.ts::walkFormTree`). */
	readonly tree: FieldWalk;
}

/** What a slice is taken from: a document, or any holder of its three parts. */
export interface FormSliceSource {
	readonly forms: Readonly<Record<string, Form>>;
	readonly fields: Readonly<Record<string, Field>>;
	readonly fieldOrder: Readonly<Record<string, readonly Uuid[]>>;
}

type SequencePart = IdentityKey;

/** The three parts a slice is read from, for the answer in front. */
interface SliceRecords {
	readonly form: Form;
	readonly fields: FormSliceSource["fields"];
	readonly fieldOrder: FormSliceSource["fieldOrder"];
}

/**
 * The parts a slice is keyed by, in walk order: the form record, the form's
 * order array, then for each uuid of the tree its field record and its order
 * array, `ABSENT_PART` for either it lacks. `sliceOfParts` reads them back by
 * the same walk.
 */
function sliceParts(records: SliceRecords, tree: FieldWalk): SequencePart[] {
	const { form, fields, fieldOrder } = records;
	const parts: SequencePart[] = [
		form,
		ownRecordValue(fieldOrder, form.uuid) ?? ABSENT_PART,
	];
	for (const uuid of tree.uuids) {
		parts.push(
			ownRecordValue(fields, uuid) ?? ABSENT_PART,
			ownRecordValue(fieldOrder, uuid) ?? ABSENT_PART,
		);
	}
	return parts;
}

/** The slice the parts spell, read back by the walk that wrote them. */
function sliceOfParts(
	parts: readonly SequencePart[],
	tree: FieldWalk,
): FormSlice {
	const form = parts[0] as Form;
	const fields: Record<Uuid, Field> = Object.create(null);
	const order: Record<Uuid, readonly Uuid[]> = Object.create(null);

	let at = 1;
	const formOrder = parts[at++];
	if (formOrder !== ABSENT_PART) order[form.uuid] = formOrder as Uuid[];
	for (const uuid of tree.uuids) {
		const record = parts[at++];
		const own = parts[at++];
		if (record !== ABSENT_PART) fields[uuid] = record as Field;
		if (own !== ABSENT_PART) order[uuid] = own as Uuid[];
	}
	return { formUuid: form.uuid, form, fields, order, tree };
}

/** One slice per sequence of the form's own parts (`answers.ts`). */
const sliceOfSequence = partSequenceAnswer<FormSlice, [FieldWalk]>(
	"form slice",
	sliceOfParts,
);

/** Small edits of the two field records come with their exact changed
 * keys and an unchanged key set. If none of those entries were read in
 * the previous slice, the walk must visit exactly the same nodes again:
 * it starts at the same form and every order array it follows is identical.
 * Absent records cannot have appeared. A miss always uses the full sequence. */
const sliceOfRecords = partsAnswerWithLookup<SliceRecords, FormSlice>(
	"form slice of records",
	{ form: true, fields: true, fieldOrder: true },
	({ form, fields, fieldOrder }) => ({
		form,
		fields: recordKeyOf(fields),
		fieldOrder: recordKeyOf(fieldOrder),
	}),
	(records, kept) => {
		const fields = recordEditOf(records.fields);
		const order = recordEditOf(records.fieldOrder);
		// The unchanged record can itself carry an edit from a prior batch.
		// Try single-record predecessors first, then a batch that changed both.
		if (fields) {
			const previous = kept({
				form: records.form,
				fieldOrder: recordKeyOf(records.fieldOrder),
				fields: fields.previous,
			});
			if (
				previous &&
				!fields.changed.some((key) => Object.hasOwn(previous.fields, key))
			)
				return previous;
		}
		if (order) {
			const previous = kept({
				form: records.form,
				fields: recordKeyOf(records.fields),
				fieldOrder: order.previous,
			});
			if (
				previous &&
				!order.changed.some((key) => Object.hasOwn(previous.order, key))
			)
				return previous;
		}
		if (fields && order) {
			const previous = kept({
				form: records.form,
				fields: fields.previous,
				fieldOrder: order.previous,
			});
			if (
				previous &&
				!fields.changed.some((key) => Object.hasOwn(previous.fields, key)) &&
				!order.changed.some((key) => Object.hasOwn(previous.order, key))
			)
				return previous;
		}
		// The form uuid seeds the walk. Each next edge is given by an array in
		// the sequence, so an identical sequence always spells this exact tree.
		const tree = fieldWalkOf(records.fieldOrder, records.form.uuid);
		return sliceOfSequence(sliceParts(records, tree), tree);
	},
);

/**
 * `formUuid`'s slice of `source`, or `undefined` where `source` holds no form
 * record of that uuid (or one that names another uuid): a form the document
 * does not hold has no slice, and each answer over a slice says what its
 * asker gets then.
 */
export function formSliceOf(
	source: FormSliceSource,
	formUuid: Uuid,
): FormSlice | undefined {
	const form = ownRecordValue(source.forms, formUuid);
	if (form === undefined || form.uuid !== formUuid) return undefined;
	return sliceOfRecords({
		form,
		fields: source.fields,
		fieldOrder: source.fieldOrder,
	});
}
