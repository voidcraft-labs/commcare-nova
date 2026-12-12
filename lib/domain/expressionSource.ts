// Stored expressions are read as trees. Human text is a projection with the
// actual form context; prose has its own projection over current names.

import type { BlueprintDoc } from "./blueprint";
import { type FormPrintContext, printFormExpression } from "./expression/print";
import type {
	Expression,
	ExpressionSlotRef,
	ProseSlotRef,
	Term,
} from "./expression/types";
import type { Field } from "./fields";
import {
	isProseTemplate,
	type ProsePart,
	type ProseTemplate,
	projectProseTemplate,
} from "./prose";
import type { ReferenceNamesDoc } from "./referenceNames";
import {
	type ExpressionReadableDoc,
	expressionSlotValue,
	FIELD_REFERENCE_SLOTS,
	type FieldProseSlotId,
	fieldSlotApplies,
	readSlotValues,
	type SlotStringEntry,
	translatedFieldProse,
} from "./referenceSlots";

/** The actual stored tree behind one registered, identity-bearing slot. */
export function expressionAt(
	doc: ExpressionReadableDoc,
	ref: ExpressionSlotRef,
): Expression | undefined {
	return expressionSlotValue(doc, ref);
}

/** Display only. Runtime and wire consumers read the tree directly. */
export function expressionDisplayText(
	expression: Expression | undefined,
	context: FormPrintContext,
): string | undefined {
	return expression === undefined
		? undefined
		: printFormExpression(expression, context).text;
}

const PROSE_SLOTS = FIELD_REFERENCE_SLOTS.filter(
	(entry) => entry.kind === "prose",
);

/** The canonical stored template behind a scalar prose slot. */
export function fieldProseTemplate(
	field: Field,
	slot: Exclude<FieldProseSlotId, "option_label" | "option_extended_text">,
): ProseTemplate | undefined {
	const entry = PROSE_SLOTS.find((candidate) => candidate.slot === slot);
	if (entry === undefined) return undefined;
	const value = readSlotValues(field, entry.path)[0]?.value;
	return isProseTemplate(value) ? value : undefined;
}

/** Inspection projection; unresolved names remain visible as repair text. */
export function proseSource(
	field: Field,
	slot: Exclude<FieldProseSlotId, "option_label" | "option_extended_text">,
	doc: ReferenceNamesDoc,
): string | undefined {
	const template = fieldProseTemplate(field, slot);
	return template === undefined
		? undefined
		: projectProseTemplate(template, doc).text;
}

export function proseSourceEntries(
	field: Field,
	slot: FieldProseSlotId,
	doc: ReferenceNamesDoc,
): SlotStringEntry[] {
	const entry = PROSE_SLOTS.find((candidate) => candidate.slot === slot);
	if (entry === undefined) return [];
	return readSlotValues(field, entry.path).flatMap(({ indices, value }) =>
		isProseTemplate(value)
			? [{ indices, text: projectProseTemplate(value, doc).text }]
			: [],
	);
}

export interface ProseRead {
	readonly language?: string;
	readonly slot: FieldProseSlotId;
	readonly text: string;
	readonly indices: readonly number[];
	readonly template: ProseTemplate;
}

/** Registered prose carriers applicable to this field kind, in member order. */
export function proseSurfaceReads(
	field: Field,
	doc: ReferenceNamesDoc & Pick<BlueprintDoc, "localization">,
): ProseRead[] {
	return proseSurfaceTemplates(field, doc).map((read) => ({
		...read,
		text: projectProseTemplate(read.template, doc).text,
	}));
}

/** The same live source and translated wording without projecting display text. */
export function proseSurfaceTemplates(
	field: Field,
	doc: Pick<BlueprintDoc, "localization">,
): Omit<ProseRead, "text">[] {
	const reads: Omit<ProseRead, "text">[] = [];
	const repeatMode = field.kind === "repeat" ? field.repeat_mode : undefined;
	for (const entry of PROSE_SLOTS) {
		if (!fieldSlotApplies(entry, field.kind, repeatMode)) continue;
		for (const { indices, value } of readSlotValues(field, entry.path)) {
			if (!isProseTemplate(value)) continue;
			reads.push({
				slot: entry.slot,
				indices,
				template: value,
			});
		}
	}
	for (const { ref, indices, template, language } of translatedFieldProse(
		doc.localization,
		field,
	))
		reads.push({
			slot: ref.slot,
			language,
			indices,
			template,
		});
	return reads;
}

/** The slot a prose read occupies, the address its checking context is built
 *  from. An option label names its option by identity; a read whose option
 *  is gone has no slot. */
export function proseReadSlotRef(
	field: Field,
	read: Pick<ProseRead, "slot" | "indices">,
): ProseSlotRef | undefined {
	if (read.slot !== "option_label" && read.slot !== "option_extended_text")
		return { entity: "field", uuid: field.uuid, slot: read.slot };
	const option =
		"optionsSource" in field && field.optionsSource.kind === "inline"
			? field.optionsSource.options[read.indices[0] ?? -1]
			: undefined;
	return option === undefined
		? undefined
		: {
				entity: "field",
				uuid: field.uuid,
				slot: read.slot,
				member: { optionUuid: option.uuid },
			};
}

/** The value a prose reference part reads, as the term the checker types.
 *  Literal text reads nothing, and a calculated value is no one term: the
 *  expression enumeration checks it in its prose slot. */
export function prosePartTerm(part: ProsePart): Term | undefined {
	switch (part.kind) {
		case "text":
		case "value":
			return undefined;
		case "field-ref":
			return { kind: "field", uuid: part.uuid };
		case "case-ref":
			return {
				kind: "form-case",
				caseType: part.caseType,
				property: part.property,
			};
		/* Wording reads the worker's record, as the part's lowering does
		 * (`proseExpression.ts::proseReferenceExpression`). */
		case "user-property-ref":
			return {
				kind: "session-user-property",
				userPropertyUuid: part.userPropertyUuid,
				source: "worker-record",
			};
		case "user-ref":
			return {
				kind: "session-user",
				field: part.property,
				source: "worker-record",
			};
	}
}
