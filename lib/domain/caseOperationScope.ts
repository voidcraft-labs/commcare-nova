// lib/domain/caseOperationScope.ts
//
// Which of a form's answers one case operation can reach.
//
// This is ONE rule with two callers that must never disagree: the
// validator refuses a reference that breaks it
// (`rules/caseOperations.ts::validateOperationTerm` and the identity-key
// arm of `validateOperation`), and the builder's answer pickers offer
// only references that satisfy it
// (`components/builder/case-operations/formFieldScope.ts`). If the
// editor were stricter it would hide legal authoring; if it were looser
// it would offer a choice the commit gate then rejects — the
// offer-then-reject drift valid-by-construction exists to prevent.
//
// So the rule lives here rather than in either caller, in the domain
// vocabulary both already speak.

import type { CasePropertyDataType } from "./casePropertyTypes";
import type { Uuid } from "./uuid";

/**
 * Whether an operation may read an answer, by repeat scope alone.
 *
 * An answer outside every repeat has one value per submission and is
 * always readable. A repeated answer has one value per iteration. The
 * operation can read its own row or a particular enclosing row, which
 * already exists for that operation. A sibling or child can have many rows.
 */
export function operationCanReadFormField(
	fieldRepeat: Uuid | undefined,
	operationRepeat: Uuid | undefined,
	operationRepeatAncestors: readonly Uuid[] = [],
): boolean {
	return (
		fieldRepeat === undefined ||
		fieldRepeat === operationRepeat ||
		operationRepeatAncestors.includes(fieldRepeat)
	);
}

/**
 * Whether an answer sits in exactly the scope a create's identity key must.
 *
 * An ordinary repeated key must be on its own row. A separate explicit
 * target flag permits deliberate reuse of a case keyed from an outer answer.
 */
export function formFieldCorrelatesWithCreate(
	fieldRepeat: Uuid | undefined,
	operationRepeat: Uuid | undefined,
): boolean {
	return fieldRepeat === operationRepeat;
}

/**
 * Whether an answer can serve as an authored create's identity key.
 *
 * Core reads a question's answer as one text value when it builds the ID.
 * Several choices supply their serialized answer, just as they do in the
 * form. A display or structural node supplies no answer.
 */
export function formFieldCanKeyCreate(field: {
	readonly kind: string;
	readonly dataType: CasePropertyDataType | undefined;
}): boolean {
	return (
		field.kind !== "label" &&
		(field.kind === "hidden" || field.dataType !== undefined)
	);
}

/** These answers can submit `child` or `extension` as their text. */
export function formFieldCanSetCaseRelationship(kind: string | undefined) {
	return (
		kind === "text" ||
		kind === "single_select" ||
		kind === "multi_select" ||
		kind === "hidden"
	);
}

/** An outer answer supplies the same key to each row of this repeat within
 * its own enclosing row. A sibling repeat has no such binding. */
export function formFieldSharesCreateKey(
	fieldRepeat: Uuid | undefined,
	operationRepeat: Uuid | undefined,
	ancestors?: readonly Uuid[],
): boolean {
	return (
		operationRepeat !== undefined &&
		fieldRepeat !== operationRepeat &&
		operationCanReadFormField(fieldRepeat, operationRepeat, ancestors)
	);
}
