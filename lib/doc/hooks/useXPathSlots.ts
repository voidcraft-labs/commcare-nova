/** Text projections and parse callbacks for one actual expression slot. */
"use client";

import { useCallback, useMemo } from "react";
import {
	buildExpressionEditorContext,
	type ExpressionEditorContext,
} from "@/lib/codemirror/expressionEditorContext";
import {
	parseFormExpressionForSlot,
	projectFormExpression,
} from "@/lib/doc/expressionText";
import { lookupExpressionDefinitions } from "@/lib/doc/lookupExpressionContext";
import type { LookupValidationContext } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { documentAnswerBy } from "@/lib/domain/answers";
import {
	type FormStructure,
	formStructure,
} from "@/lib/domain/expression/formStructure";
import type {
	Expression,
	ProseSlotRef,
	SlotContextRef,
} from "@/lib/domain/expression/types";
import type { ProseAtomPart, ProseValuePart } from "@/lib/domain/prose";
import { canonicalProseAtom } from "@/lib/domain/proseExpression";
import { expressionSlotKey } from "@/lib/domain/referenceSlots";
import { isDeeplySettled } from "@/lib/domain/settled";
import { useLookupCommitState } from "../lookupCommitContext";
import { useBlueprintDoc, useBlueprintDocApi } from "./useBlueprintDoc";
import {
	type ExpressionSlotCandidate,
	expressionCandidateDoc,
} from "./useExpressionSlotContext";

function useProjection(
	expression: Expression | undefined,
	slot: SlotContextRef | undefined,
	candidate: ExpressionSlotCandidate | undefined,
	form: FormStructure | undefined,
	layout: boolean,
) {
	const doc = useBlueprintDoc((current) => current);
	const { lookupContext } = useLookupCommitState();
	return useMemo(() => {
		if (expression === undefined) return { ok: true, text: "" };
		const current =
			slot === undefined
				? undefined
				: expressionCandidateDoc(doc, slot, candidate);
		if (current === undefined || slot === undefined)
			return { ok: false, text: "Unresolved expression" };
		const projection = projectFormExpression(
			current,
			slot,
			expression,
			lookupExpressionDefinitions(lookupContext),
			{ form, layout },
		);
		return { ...projection, ok: projection.unresolved.length === 0 };
	}, [doc, slot, expression, candidate, lookupContext, form, layout]);
}

/** The stored expression as an editor shows it: the canonical print, on
 * one line when it fits the printer's width, else laid out over lines. An
 * editor closes onto this after a save, so what a person sees is always
 * what was stored. */
export function useExpressionProjection(
	expression: Expression | undefined,
	slot: SlotContextRef | undefined,
	candidate?: ExpressionSlotCandidate,
	form?: FormStructure,
) {
	return useProjection(expression, slot, candidate, form, true);
}

/** The stored expression's canonical print on one line, for surfaces that
 * show it inline rather than in an editor. */
export function useFormExpressionText(
	expression: Expression | undefined,
	slot: SlotContextRef | undefined,
	candidate?: ExpressionSlotCandidate,
	form?: FormStructure,
): string {
	return useProjection(expression, slot, candidate, form, false).text;
}

/** A calculated value's formula on one line, as its chip shows it; undefined
 *  where the slot is gone or the expression no longer prints
 *  (`projectFormExpression` reports it unresolved). */
export function useProseValueText(
	part: ProseValuePart,
	slot: ProseSlotRef | undefined,
): string | undefined {
	const projection = useProjection(
		part.expression,
		slot,
		undefined,
		undefined,
		false,
	);
	return slot !== undefined && projection.ok ? projection.text : undefined;
}

/** Parses a formula in a prose slot and builds its part with
 *  `canonicalProseAtom`, so a formula that only reads one reference becomes
 *  that reference. `current` is the expression of the part being edited.
 *  Throws an `Error` holding the parse's sentences joined by a space, as
 *  `useParseFormExpression` does; the slot's check is the editor's lint. */
export function useParseProseValue(
	slot: ProseSlotRef | undefined,
	current?: Expression,
): (text: string) => ProseAtomPart {
	const api = useBlueprintDocApi();
	const { lookupContext } = useLookupCommitState();
	return useCallback(
		(text: string) => {
			if (slot === undefined)
				throw new Error(
					"This text's place in the app changed. Reopen it to use the latest version.",
				);
			const parsed = parseFormExpressionForSlot(
				api.getState().doc,
				slot,
				text,
				lookupExpressionDefinitions(lookupContext),
				current === undefined ? {} : { current },
			);
			if (!parsed.ok)
				throw new Error(parsed.issues.map((issue) => issue.message).join(" "));
			if (parsed.expression === undefined)
				throw new Error(
					"A calculated value needs a formula. You can write one here.",
				);
			return canonicalProseAtom(parsed.expression);
		},
		[api, slot, current, lookupContext],
	);
}

/** Missing context or invalid source refuses the save; text never becomes stored fallback. */
export function useParseFormExpression(
	slot: SlotContextRef | undefined,
	candidate?: ExpressionSlotCandidate,
	form?: FormStructure,
): (text: string) => Expression {
	const api = useBlueprintDocApi();
	const { lookupContext } = useLookupCommitState();
	return useCallback(
		(text: string) => {
			const doc =
				slot === undefined
					? undefined
					: expressionCandidateDoc(api.getState().doc, slot, candidate);
			if (doc === undefined || slot === undefined)
				throw new Error(
					"This expression's place in the app changed. Reopen it to use the latest version.",
				);
			const parsed = parseFormExpressionForSlot(
				doc,
				slot,
				text,
				lookupExpressionDefinitions(lookupContext),
				{ form },
			);
			if (!parsed.ok)
				throw new Error(parsed.issues.map((issue) => issue.message).join(" "));
			if (parsed.expression === undefined)
				throw new Error("Enter an expression before saving.");
			return parsed.expression;
		},
		[api, slot, candidate, lookupContext, form],
	);
}

/** The form view and calculated value an editor context binds against. */
interface EditorContextOptions {
	readonly form: FormStructure | undefined;
	readonly current: Expression | undefined;
}

/**
 * The slot's editor context for one document, kept per lookup definitions,
 * slot, form, calculated value and pending candidate. Lint, every completion
 * source and the chips each ask for it on a keystroke, and an idle display
 * asks on every change to the document; each reads the one context those
 * produce, whichever mounted editor asks.
 *
 * The lookup context, the form view, the calculated value and the
 * candidate's value are keyed by identity: each is replaced, never changed,
 * so one object always names the same definitions, structure or entity. A
 * candidate is the same when it substitutes the same entity value, since
 * mounts rebuild the wrapper object on every render; `current` is the same
 * object or both absent.
 */
const keptEditorContext = documentAnswerBy(
	"expression editor context",
	(
		slot: SlotContextRef,
		lookupContext: LookupValidationContext,
		candidate: ExpressionSlotCandidate | undefined,
		options: EditorContextOptions,
	) => [
		expressionSlotKey(slot),
		lookupContext,
		options.form,
		options.current,
		candidate?.entity,
		candidate?.value,
	],
	(
		doc,
		slot: SlotContextRef,
		lookupContext: LookupValidationContext,
		candidate: ExpressionSlotCandidate | undefined,
		options: EditorContextOptions,
	): ExpressionEditorContext | undefined => {
		const candidateDoc = expressionCandidateDoc(doc, slot, candidate);
		return (
			candidateDoc &&
			buildExpressionEditorContext(
				candidateDoc,
				structuredClone(slot),
				lookupContext,
				{
					form: options.form,
					...(options.current && { current: options.current }),
				},
			)
		);
	},
);

/** The slot's editor context for one document (`keptEditorContext`). */
export function expressionEditorContextFor(
	doc: BlueprintDoc,
	slot: SlotContextRef,
	lookupContext: LookupValidationContext,
	candidate?: ExpressionSlotCandidate,
	form?: FormStructure,
	current?: Expression,
): ExpressionEditorContext | undefined {
	// A pending view or value belongs to the editing surface. Never freeze
	// either as part of a shared answer.
	if (
		(form && form !== formStructure(doc, form.formUuid)) ||
		(current && !isDeeplySettled(current))
	) {
		const candidateDoc = expressionCandidateDoc(doc, slot, candidate);
		return (
			candidateDoc &&
			buildExpressionEditorContext(candidateDoc, slot, lookupContext, {
				form,
				...(current && { current }),
			})
		);
	}
	return keptEditorContext(doc, slot, lookupContext, candidate, {
		form,
		current,
	});
}

/** The slot's editor context for the current document, the one every asker
 * of this document shares (`expressionEditorContextFor`). */
export function useExpressionEditorContext(
	slot: SlotContextRef | undefined,
	candidate?: ExpressionSlotCandidate,
	form?: FormStructure,
	current?: Expression,
) {
	const api = useBlueprintDocApi();
	const { lookupContext } = useLookupCommitState();
	return useCallback(
		() =>
			slot === undefined
				? undefined
				: expressionEditorContextFor(
						api.getState().doc,
						slot,
						lookupContext,
						candidate,
						form,
						current,
					),
		[api, slot, candidate, lookupContext, form, current],
	);
}

/** A value that changes whenever what an open expression editor's
 * identities resolve against changes: the document or the Project's lookup
 * definitions. An editor reconciles its draft when it changes, because a
 * peer's rename can change a draft's spelling without changing the stored
 * expression's own text. */
export function useExpressionScopeRevision(): object {
	const doc = useBlueprintDoc((current) => current);
	const { lookupContext } = useLookupCommitState();
	return useMemo(() => ({ doc, lookupContext }), [doc, lookupContext]);
}
