// components/builder/case-operations/formFieldScope.ts
//
// Which of a form's answers one case operation may read.
//
// The rules themselves are NOT here: `operationCanReadFormField` and
// `formFieldCanKeyCreate` live in `lib/domain/caseOperationScope.ts` and
// the validator calls the same two functions
// (`rules/caseOperations.ts::validateOperationTerm` and the identity-key
// arm of `validateOperation`). This module only applies them to a form's
// answers, so the picker offers exactly what the commit gate accepts and
// there is no second implementation to keep in step.
//
// Pure over `FormFieldEntry[]` (`lib/doc/hooks/useFormFieldEntries`), so
// the application is unit-testable without a document or a render.

import type { EditorFormFieldDecl } from "@/components/builder/shared/formFieldPresentation";
import type {
	FormFieldEntry,
	FormFieldEntryWithAncestors,
} from "@/lib/doc/hooks/useFormFieldEntries";
import {
	type CaseOperation,
	formFieldCanKeyCreate,
	formFieldCorrelatesWithCreate,
	formFieldSharesCreateKey,
	operationCanReadFormField,
	type Uuid,
} from "@/lib/domain";
import {
	type Expression,
	type Term,
	walkExpressionTerms,
} from "@/lib/domain/expression";
import type { FormStructure } from "@/lib/domain/expression/formStructure";
import { scalarRepeatPathFrom } from "@/lib/domain/expression/openingRepeat";

function declOf(entry: FormFieldEntry): EditorFormFieldDecl {
	return {
		uuid: entry.uuid,
		label: entry.label,
		id: entry.id,
		dataType: entry.dataType,
	};
}

/** Whether a field carries an answer an expression can read at all. */
function carriesAnswer(entry: FormFieldEntry): boolean {
	// A hidden field has no data type of its own but always holds a value:
	// the same admission `expressionContext` gives the validator's checker.
	return entry.dataType !== undefined || entry.kind === "hidden";
}

/**
 * The answers an operation running over `repeat` (or `undefined` for a
 * singular operation) may read, in canvas order.
 */
export function operationFormFieldDecls(
	entries: readonly (FormFieldEntry &
		Partial<Pick<FormFieldEntryWithAncestors, "repeatAncestors">>)[],
	repeat: Uuid | undefined,
	form?: FormStructure,
): readonly EditorFormFieldDecl[] {
	const ancestors = entries.find(
		(entry) => entry.uuid === repeat,
	)?.repeatAncestors;
	const context = repeat === undefined ? [] : [...(ancestors ?? []), repeat];
	return entries
		.filter(
			(entry) =>
				carriesAnswer(entry) &&
				(operationCanReadFormField(entry.repeat, repeat, ancestors) ||
					(form !== undefined &&
						entry.repeatAncestors !== undefined &&
						scalarRepeatPathFrom(form, entry.repeatAncestors, context))),
		)
		.map(declOf);
}

/**
 * The answers that can key an authored create. An outer answer can
 * explicitly share a case across rows.
 * A question with several choices uses the saved choice codes as its key.
 */
export function identityKeyFieldDecls(
	entries: readonly (FormFieldEntry &
		Partial<Pick<FormFieldEntryWithAncestors, "repeatAncestors">>)[],
	repeat: Uuid | undefined,
): readonly (EditorFormFieldDecl & { readonly shareKeyAcrossRows?: true })[] {
	const ancestors = entries.find(
		(entry) => entry.uuid === repeat,
	)?.repeatAncestors;
	return entries.flatMap((entry) => {
		if (!formFieldCanKeyCreate(entry)) return [];
		if (formFieldCorrelatesWithCreate(entry.repeat, repeat))
			return [declOf(entry)];
		if (formFieldSharesCreateKey(entry.repeat, repeat, ancestors))
			return [{ ...declOf(entry), shareKeyAcrossRows: true as const }];
		return [];
	});
}

/** Every repeat in the form, for the multiplicity picker. */
export function repeatFieldDecls(
	entries: readonly FormFieldEntry[],
): readonly EditorFormFieldDecl[] {
	return entries.filter((entry) => entry.kind === "repeat").map(declOf);
}

/** Whether an operation's saved reads survive a change of multiplicity. */
export function operationReadsOutsideRepeat(
	entries: readonly FormFieldEntry[],
	operation: CaseOperation,
	nextRepeat: Uuid | undefined,
	form?: FormStructure,
): boolean {
	const admissible = new Set(
		operationFormFieldDecls(entries, nextRepeat, form).map((decl) => decl.uuid),
	);
	return referencedFieldUuids(operation).some((uuid) => !admissible.has(uuid));
}

/**
 * Every form answer this operation reads, in no particular order.
 *
 * Walks the typed ASTs rather than the object graph, and counts a
 * capture's file link as a read of its question, and a `new` target's
 * identity key: `idFrom` is a field reference the same
 * repeat-correlation rule governs, even though it is not a `field` term.
 */
export function referencedFieldUuids(
	operation: CaseOperation,
): readonly Uuid[] {
	const found = new Set<Uuid>();
	const visitTerm = (term: Term) => {
		if (term.kind === "field") found.add(term.uuid);
		if (term.kind === "capture-link") found.add(term.field);
	};
	const expression = (value: Expression | undefined) => {
		if (value !== undefined) walkExpressionTerms(value, visitTerm);
	};
	const target = (value: CaseOperation["target"] | null) => {
		if (value === null || value === undefined) return;
		if (value.kind === "expression") expression(value.expr);
		if (value.kind === "new" && value.idFrom !== undefined) {
			found.add(value.idFrom);
		}
	};

	target(operation.target);
	expression(operation.condition);
	expression(operation.name);
	expression(operation.owner);
	expression(operation.ownerCondition);
	expression(operation.ownerAfterCreate?.value);
	expression(operation.ownerAfterCreate?.condition);
	if (operation.action === "create")
		expression(operation.typeChoice?.condition);
	expression(operation.typeExpression);
	expression(operation.retypeExpression);
	expression(operation.retypeCondition);
	expression(operation.closeCondition);
	expression(operation.rename);
	expression(operation.renameCondition);
	for (const write of operation.writes ?? []) {
		expression(write.value);
		expression(write.condition);
	}
	for (const link of operation.links ?? []) target(link.target);
	return [...found];
}
