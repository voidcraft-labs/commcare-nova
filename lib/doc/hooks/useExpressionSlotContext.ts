"use client";

import { useCallback, useMemo } from "react";
import type {
	BlueprintDoc,
	CalculatedSort,
	CaseOperation,
	Column,
	Field,
	FormLink,
	SearchInputDef,
} from "@/lib/domain";
import { slotContext } from "@/lib/domain/expression/context";
import type {
	ExpressionSlotRef,
	SlotContextRef,
} from "@/lib/domain/expression/types";
import { settledEditOf } from "@/lib/domain/settled";
import { lookupTypeIndex } from "../commitVerdicts";
import { useLookupCommitState } from "../lookupCommitContext";
import { useBlueprintDoc, useBlueprintDocApi } from "./useBlueprintDoc";

/** A whole pending entity; partial source/type patches cannot invent context. */
export type ExpressionSlotCandidate =
	| {
			readonly entity: "detail-tab";
			readonly value: import("@/lib/domain/detailTabs").DetailTab;
	  }
	| { readonly entity: "field"; readonly value: Field }
	| { readonly entity: "search-input"; readonly value: SearchInputDef }
	| { readonly entity: "column"; readonly value: Column }
	| { readonly entity: "case-sort"; readonly value: CalculatedSort }
	| { readonly entity: "case-operation"; readonly value: CaseOperation }
	| { readonly entity: "form-link"; readonly value: FormLink };

/** Keep the real owner and siblings while substituting one complete candidate.
 *  A prose slot's entity is its field, so the field arm substitutes for it.
 *  The candidate document holds a copy of the candidate, which `produce`
 *  freezes, so the editor's own value stays as the editor holds it. */
export function expressionCandidateDoc(
	doc: BlueprintDoc,
	slot: SlotContextRef,
	candidate?: ExpressionSlotCandidate,
): BlueprintDoc | undefined {
	if (candidate === undefined) return doc;
	const value = candidate.value;
	if (candidate.entity === "detail-tab") {
		if (
			slot.entity !== "module" ||
			!("member" in slot) ||
			!("tabUuid" in slot.member) ||
			slot.member.tabUuid !== candidate.value.uuid
		)
			return undefined;
		const list = doc.modules[slot.uuid]?.caseListConfig;
		if (!list) return undefined;
		const tab = structuredClone(candidate.value);
		return settledEditOf(doc, (draft) => {
			const config = draft.modules[slot.uuid].caseListConfig;
			if (config === undefined) return;
			config.detailTabs = [
				...(list.detailTabs ?? []).filter((held) => held.uuid !== tab.uuid),
				tab,
			];
		});
	}
	if (candidate.entity === "field") {
		if (
			slot.entity !== "field" ||
			slot.uuid !== value.uuid ||
			doc.fields[slot.uuid] === undefined
		)
			return undefined;
		const field = structuredClone(candidate.value);
		return settledEditOf(doc, (draft) => {
			draft.fields[slot.uuid] = field;
		});
	}
	if (candidate.entity === "case-sort") {
		if (
			slot.entity !== "module" ||
			slot.slot !== "case_list_sort_expression" ||
			slot.member.sortUuid !== candidate.value.uuid
		)
			return undefined;
		const config = doc.modules[slot.uuid]?.caseListConfig;
		if (!config) return undefined;
		const rule = structuredClone(candidate.value);
		const other =
			config.calculatedSorts?.filter((held) => held.uuid !== rule.uuid) ?? [];
		return settledEditOf(doc, (draft) => {
			const held = draft.modules[slot.uuid].caseListConfig;
			if (held !== undefined) held.calculatedSorts = [...other, rule];
		});
	}
	if (candidate.entity === "column" || candidate.entity === "search-input") {
		if (slot.entity !== "module" || !("member" in slot)) return undefined;
		const config = doc.modules[slot.uuid]?.caseListConfig;
		if (config === undefined) return undefined;
		if (candidate.entity === "column") {
			if (
				!("columnUuid" in slot.member) ||
				slot.member.columnUuid !== value.uuid ||
				!config.columns.some((item) => item.uuid === value.uuid)
			)
				return undefined;
			const column = structuredClone(candidate.value);
			return settledEditOf(doc, (draft) => {
				const held = draft.modules[slot.uuid].caseListConfig;
				if (held === undefined) return;
				held.columns = config.columns.map((item) =>
					item.uuid === column.uuid ? column : item,
				);
			});
		}
		if (
			!("searchInputUuid" in slot.member) ||
			slot.member.searchInputUuid !== value.uuid ||
			!config.searchInputs?.some((item) => item.uuid === value.uuid)
		)
			return undefined;
		const input = structuredClone(candidate.value);
		const inputs = config.searchInputs;
		return settledEditOf(doc, (draft) => {
			const held = draft.modules[slot.uuid].caseListConfig;
			if (held === undefined) return;
			held.searchInputs = inputs.map((item) =>
				item.uuid === input.uuid ? input : item,
			);
		});
	}
	if (slot.entity !== "form" || !("member" in slot)) return undefined;
	const form = doc.forms[slot.uuid];
	if (form === undefined) return undefined;
	if (candidate.entity === "case-operation") {
		if (
			!("operationUuid" in slot.member) ||
			slot.member.operationUuid !== value.uuid ||
			!form.caseOperations?.some((item) => item.uuid === value.uuid)
		)
			return undefined;
		const operation = structuredClone(candidate.value);
		const operations = form.caseOperations;
		return settledEditOf(doc, (draft) => {
			draft.forms[slot.uuid].caseOperations = operations.map((item) =>
				item.uuid === operation.uuid ? operation : item,
			);
		});
	}
	if (
		!("linkUuid" in slot.member) ||
		slot.member.linkUuid !== value.uuid ||
		!form.formLinks?.some((item) => item.uuid === value.uuid)
	)
		return undefined;
	const link = structuredClone(candidate.value);
	const links = form.formLinks;
	return settledEditOf(doc, (draft) => {
		draft.forms[slot.uuid].formLinks = links.map((item) =>
			item.uuid === link.uuid ? link : item,
		);
	});
}

/** Missing owners after a concurrent deletion render no editor context. */
export function useExpressionSlotContext(
	slot: ExpressionSlotRef | undefined,
	candidate?: ExpressionSlotCandidate,
) {
	const doc = useBlueprintDoc((current) => current);
	const { lookupContext } = useLookupCommitState();
	const tables = useMemo(() => lookupTypeIndex(lookupContext), [lookupContext]);
	return useMemo(() => {
		if (slot === undefined) return undefined;
		const candidateDoc = expressionCandidateDoc(doc, slot, candidate);
		return candidateDoc === undefined
			? undefined
			: slotContext(candidateDoc, slot, tables);
	}, [doc, slot, candidate, tables]);
}

/** Callback-time context uses the newest committed document and lookup snapshot. */
export function useExpressionSlotContextBuilder() {
	const api = useBlueprintDocApi();
	const { lookupContext } = useLookupCommitState();
	const tables = useMemo(() => lookupTypeIndex(lookupContext), [lookupContext]);
	return useCallback(
		(slot: ExpressionSlotRef, candidate?: ExpressionSlotCandidate) => {
			const candidateDoc = expressionCandidateDoc(
				api.getState().doc,
				slot,
				candidate,
			);
			return candidateDoc === undefined
				? undefined
				: slotContext(candidateDoc, slot, tables);
		},
		[api, tables],
	);
}

/** Current Project lookup types for consumers holding an explicit document. */
export function useExpressionLookupTypes() {
	const { lookupContext } = useLookupCommitState();
	return useMemo(() => lookupTypeIndex(lookupContext), [lookupContext]);
}
