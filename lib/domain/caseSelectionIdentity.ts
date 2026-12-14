// A case change needs the identity and type of an opening choice before
// the app's links are known. The advanced entry adds the index between
// choices and allocates their tags only after those links are resolved.

import type { PersistableDoc } from "./blueprint";
import { CASE_TYPE_PATTERN } from "./expression/types";
import {
	entrySelectionSettings,
	type FormCaseSelection,
	implicitFormSelectionId,
} from "./formEntryCases";
import { firstOrderedModuleListingForm } from "./formMembership";
import { CASE_LOADING_FORM_TYPES, type CaseOperation } from "./forms";
import type { Uuid } from "./uuid";

type Selection = Pick<FormCaseSelection, "uuid" | "caseType" | "source">;

/** The same root-first menus supply the implicit IDs and the advanced loads. */
export function implicitSelectionChain(
	doc: PersistableDoc,
	formUuid: Uuid,
): readonly { moduleUuid: Uuid; caseType: string }[] {
	const form = doc.forms[formUuid];
	if (!form || !CASE_LOADING_FORM_TYPES.has(form.type)) return [];
	const owner = firstOrderedModuleListingForm(doc, formUuid) as
		| Uuid
		| undefined;
	if (owner === undefined || !doc.modules[owner]?.caseType) return [];
	const chain: { moduleUuid: Uuid; caseType: string }[] = [];
	const seen = new Set<Uuid>();
	let moduleUuid: Uuid | undefined = owner;
	while (moduleUuid !== undefined && !seen.has(moduleUuid)) {
		seen.add(moduleUuid);
		const caseType = doc.modules[moduleUuid]?.caseType;
		if (caseType) {
			if (!CASE_TYPE_PATTERN.test(caseType)) return [];
			chain.push({ moduleUuid, caseType });
		}
		moduleUuid = doc.modules[moduleUuid]?.parentCaseModuleUuid;
	}
	return chain.reverse();
}

/** Manual sources retain their list, including any other types it offers.
 * A shared entry replaces sources and types in its own order while keeping
 * the parent's choice IDs. A synthetic worker load has a separate target
 * and is never a member of the implicit menu chain. */
export function orderCaseSelections(
	doc: PersistableDoc,
	formUuid: Uuid,
): readonly Selection[] {
	const form = doc.forms[formUuid];
	if (!form) return [];
	const shared = form.shadowOf;
	if (shared) {
		const parent = doc.forms[shared.form];
		if (!parent || parent.shadowOf) return [];
		const choices = new Set(
			orderCaseSelections(doc, parent.uuid).map((row) => row.uuid),
		);
		// A shared entry can replace its parent's generated worker choice.
		// Keep that row's position without planning the parent's actions.
		if (parent.caseSelections === undefined)
			choices.add(implicitFormSelectionId(parent.uuid, "worker-record"));
		return (entrySelectionSettings(form) ?? []).filter(
			(row, index) =>
				shared.selections[index].kind === "add" || choices.has(row.uuid),
		);
	}
	return (
		form.caseSelections ??
		implicitSelectionChain(doc, formUuid).map(({ moduleUuid, caseType }) => ({
			uuid: implicitFormSelectionId(formUuid, moduleUuid),
			caseType,
			source: { kind: "choose" as const, module: moduleUuid },
		}))
	);
}

/** The last manual load of the owner's type supplies the session case.
 * A shared entry can replace that same choice with an automatic source. */
export function ownFormSelectionIndex(
	doc: PersistableDoc,
	formUuid: Uuid,
): number | undefined {
	const form = doc.forms[formUuid];
	if (form?.shadowOf) {
		const parent = doc.forms[form.shadowOf.form];
		if (!parent || parent.shadowOf) return undefined;
		const own = ownFormSelectionIndex(doc, parent.uuid);
		if (own === undefined) return undefined;
		const id = orderCaseSelections(doc, parent.uuid)[own]?.uuid;
		const index = form.shadowOf.selections.findIndex(
			(row) => row.kind === "replace" && row.selection === id,
		);
		return index < 0 ? undefined : index;
	}
	if (!form || form.type === "registration") return undefined;
	if (form.caseSelections !== undefined) {
		const menu = firstOrderedModuleListingForm(doc, formUuid);
		const type = menu === undefined ? undefined : doc.modules[menu]?.caseType;
		const index = form.caseSelections.findLastIndex(
			(row) => row.source.kind === "choose" && row.caseType === type,
		);
		return index < 0 ? undefined : index;
	}
	const count = implicitSelectionChain(doc, formUuid).length;
	return count === 0 ? undefined : count - 1;
}

/** A placement target names a choice by UUID. A legacy menu reference can
 * identify a choice only when exactly one manual load uses that list. */
export function orderSelectionIndex(
	doc: PersistableDoc,
	formUuid: Uuid,
	target: CaseOperation["target"] | null | undefined,
): number | undefined {
	if (target?.kind === "session") return ownFormSelectionIndex(doc, formUuid);
	if (
		target?.kind !== "expression" ||
		target.expr.kind !== "term" ||
		target.expr.term.kind !== "session-datum"
	)
		return undefined;
	const ref = target.expr.term.datum;
	if (ref.kind !== "form-selection" && ref.kind !== "selected-case")
		return undefined;
	let found: number | undefined;
	for (const [index, row] of orderCaseSelections(doc, formUuid).entries()) {
		if (
			ref.kind === "form-selection"
				? row.uuid !== ref.selection
				: row.source.kind !== "choose" || row.source.module !== ref.module
		)
			continue;
		if (found !== undefined) return undefined;
		found = index;
	}
	return found;
}
