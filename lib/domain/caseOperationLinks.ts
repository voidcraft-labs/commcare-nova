import {
	advancedLoadTags,
	menuEntriesAreAdvanced,
	ownFormSelectionIndex,
} from "./advancedEntryDatums";
import type { BlueprintDoc } from "./blueprint";
import { formSelectsSeveralCases } from "./caseEffectLayout";
import { createsFreshCaseId } from "./caseIdentityCalculation";
import { sameCaseOperationTargetIdentity } from "./caseOperationDependencies";
import { normalizeCaseScalarTextValue } from "./caseScalarText";
import { caseOperationExpressionSnapshotTypes } from "./caseTargetOrder";
import { caseWriteValueField } from "./caseWriteViews";
import { entrySelections, rootSelectionAlignment } from "./entryDatumSupplies";
import { entryPointAt, listedFormLinkPause } from "./entryPoints";
import { type ExpressionNode, expressionChildren } from "./expression/children";
import { fixedChoiceText } from "./expression/choiceValue";
import {
	type DatumRef,
	type Expression,
	isInstanceArm,
	isTerm,
} from "./expression/types";
import { functionRow } from "./expression/vocabulary/functions";
import { isDeviceCaseOptionsSource } from "./fields";
import { entrySelectionSettings, formContentUuid } from "./formEntryCases";
import {
	type CaseOperation,
	type CaseOperationLink,
	linkRequiresTypeGuard,
} from "./forms";
import { formRouteUuids, menuFormUuidsOf } from "./listedForms";
import { moduleIsCaseFirst } from "./menuForms";
import { menuScreenOf } from "./menuScreens";
import { declaresAndroid, declaresWebApps } from "./platforms";
import { moduleUuidOfForm } from "./postSubmit";
import type { Uuid } from "./uuid";

export { formSelectsSeveralCases };

/** A miss clears this connection. The shared update has always used a
 * typed lookup without a guard, including in documents saved before an
 * individual link could record that choice. */
export function caseLinkUsesLookup(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	link: CaseOperationLink,
): boolean {
	return (
		link.nativeIndex === "lookup" ||
		(operation.action === "own" &&
			linkRequiresTypeGuard(link) &&
			formSelectsSeveralCases(doc, formUuid))
	);
}

function alwaysTrue(condition: Expression): boolean {
	return (
		condition.kind === "match-all" ||
		(condition.kind === "term" &&
			condition.term.kind === "literal" &&
			condition.term.value === true)
	);
}

/** XpathCoalesceFunc skips exactly empty text. CaseXmlParser.indexCase
 * trims the chosen value, so spaces alone can still clear the link. */
type IdSupply = "id" | "id-or-empty" | "unchecked";

function alternatives(values: readonly IdSupply[]): IdSupply {
	if (values.includes("unchecked")) return "unchecked";
	return values.includes("id-or-empty") ? "id-or-empty" : "id";
}

function datumSupply(
	datum: DatumRef,
	openingValues: ReadonlyMap<Uuid, IdSupply>,
): IdSupply {
	switch (datum.kind) {
		case "entry-value":
			return openingValues.get(datum.datum) ?? "unchecked";
		case "tile-group-parents":
			// The selected cases can have no matching index to join.
			return "id-or-empty";
		case "selected-case":
		case "form-selection":
		case "worker-record":
		case "new-case":
		case "new-child-case":
			// Choices, checked automatic loads and allocated IDs.
			return "id";
	}
}

/** Only Android's ordinary StringWidget trims text before checking
 * required. Web Apps, StringNumberWidget and IntentWidget can send spaces. */
function answerSupply(
	doc: BlueprintDoc,
	form: Uuid,
	repeat: Uuid | undefined,
	uuid: Uuid,
): IdSupply {
	const field = doc.fields[uuid];
	if (field?.kind === "single_select") {
		const source = field.optionsSource;
		if (source.kind !== "inline" && !isDeviceCaseOptionsSource(source))
			return "unchecked";
	} else if (
		field?.kind !== "text" ||
		declaresWebApps(doc) ||
		field.keypad ||
		field.androidApp
	)
		return "unchecked";
	if (!field.required || !alwaysTrue(field.required)) return "id-or-empty";
	// A required answer can still be absent under a display condition or
	// inside a repeat with no row. The operation's own row already exists.
	const seen = new Set<Uuid>();
	for (let id = uuid; id !== form; id = doc.fieldParent[id]) {
		if (repeat !== undefined && id === repeat) return "id";
		const node = doc.fields[id];
		if (
			!node ||
			seen.has(id) ||
			node.kind === "repeat" ||
			node.submissionPlacement ||
			("relevant" in node && node.relevant && !alwaysTrue(node.relevant))
		)
			return "id-or-empty";
		seen.add(id);
	}
	return "id";
}

/** A menu supplies a choice shared through its position by every entry.
 * Advanced loads use their own tags unless aligned with a parent form. */
function menuSharesSelection(
	doc: BlueprintDoc,
	module: Uuid,
	entry: Uuid,
	position: number,
) {
	if (!menuEntriesAreAdvanced(doc, module))
		return moduleIsCaseFirst(doc, module);
	const prefix = (form: Uuid) => {
		const alignment = rootSelectionAlignment(doc, {
			kind: "form",
			module,
			form,
		});
		const matches =
			alignment.parentEntry?.kind === "form" ? alignment.matches : [];
		return advancedLoadTags(doc, form)
			.slice(0, position + 1)
			.map((tag, index) => {
				const match = matches[index];
				return match ? (match.sourceChoice ?? match.sourceModuleUuid) : tag;
			});
	};
	const ids = prefix(entry);
	return menuFormUuidsOf(doc, module).every((form) => {
		const other = prefix(form);
		return ids.every((id, index) => id === other[index]);
	});
}

/** A menu link takes the common choices of the source menu, even on a
 * route listing only some of them. A containing menu can also supply the
 * same choice by alignment, even when the nested forms share none. */
function menuSuppliesOwnCase(doc: BlueprintDoc, module: Uuid, form: Uuid) {
	const own = ownFormSelectionIndex(doc, form);
	if (own === undefined) return false;
	const source = doc.modules[module]?.formsFromMenu?.menuUuid ?? module;
	if (menuSharesSelection(doc, source, form, own)) return true;
	const { parentEntry: parent, matches } = rootSelectionAlignment(doc, {
		kind: "form",
		module,
		form,
	});
	const match = matches[own];
	if (
		!match ||
		parent?.kind !== "form" ||
		menuScreenOf(doc, parent.module).kind === "first-menu"
	)
		return false;
	const choices = entrySelectionSettings(doc.forms[parent.form]);
	const position = choices
		? choices.findIndex((row) => row.uuid === match.sourceChoice)
		: entrySelections(doc, parent).findIndex(
				(row) => row.module === match.sourceModuleUuid,
			);
	return (
		position >= 0 &&
		menuSharesSelection(doc, parent.module, parent.form, position)
	);
}

/** An Android deep link can supply a session ID without restoring its
 * record. Every shared entry runs the same form's case changes. */
function restoredIdSupply(doc: BlueprintDoc, form: Uuid): IdSupply {
	if (!declaresAndroid(doc)) return "id";
	for (const entry of Object.values(doc.forms)) {
		if (formContentUuid(doc, entry.uuid) !== form) continue;
		const owner = moduleUuidOfForm(doc, entry.uuid);
		if (!owner) return "id-or-empty";
		for (const moduleUuid of formRouteUuids(doc, owner, entry.uuid)) {
			const target = {
				kind: "form" as const,
				moduleUuid,
				formUuid: entry.uuid,
			};
			if (entryPointAt(doc, target) && !listedFormLinkPause(doc, target))
				return "id-or-empty";
			if (
				doc.modules[moduleUuid]?.entryPoint &&
				menuSuppliesOwnCase(doc, moduleUuid, entry.uuid)
			)
				return "id-or-empty";
		}
	}
	return "id";
}

/** In the equality branch the same unfiltered answer has the tested
 * value. A different answer, including a filtered read, has no such fact. */
function testedAnswer(value: Expression, test: Expression): boolean {
	if (test.kind !== "eq" && test.kind !== "neq") return false;
	const answer = caseWriteValueField(value);
	if (!answer || answer.link) return false;
	const matches = (read: Expression, expected: Expression) => {
		const source = caseWriteValueField(read);
		return (
			source?.field === answer.field &&
			!source.link &&
			normalizeCaseScalarTextValue(fixedChoiceText(expected) ?? "") !== ""
		);
	};
	return matches(test.left, test.right) || matches(test.right, test.left);
}

/** The index and the guard evaluate separate copies of the formula.
 * Every branch and test must use only inputs shared by both binds in
 * this row. A relative path can start on a candidate case and a wildcard
 * can miss a concrete answer change. */
function sharedLookupInput(value: ExpressionNode): boolean {
	if (isTerm(value))
		return (
			value.kind === "literal" ||
			value.kind === "choice" ||
			value.kind === "session-datum" ||
			value.kind === "selected-case-row-id" ||
			(value.kind === "field" &&
				value.spelling !== "relative" &&
				!value.role &&
				!value.filters &&
				!value.rootWildcard)
		);
	if (
		isInstanceArm(value) ||
		value.kind === "table-lookup" ||
		value.kind === "choice-name"
	)
		return false;
	if (value.kind === "call")
		return (
			value.fn !== "position" &&
			functionRow(value.fn)?.effect === "pure" &&
			value.args.every(sharedLookupInput)
		);
	const children = expressionChildren(value);
	// Other leaves, including now() and today(), supply their own input.
	if (!children.length)
		return value.kind === "match-all" || value.kind === "match-none";
	return children.every(
		(child) => child.kind !== "relation" && sharedLookupInput(child.value),
	);
}

/** One required match protects every copy of that selector in the block,
 * whichever name the reader assigned the check to. A saved lookup always
 * tests its label. A guarded link can test an earlier type after a retype. */
function lookupHasGuard(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	link: CaseOperationLink,
): boolean {
	const { target } = link;
	if (target?.kind !== "expression" || !sharedLookupInput(target.expr))
		return false;
	let opening: ReadonlyMap<number, string> | undefined;
	for (const [index, other] of (operation.links ?? []).entries()) {
		if (
			!linkRequiresTypeGuard(other) ||
			caseLinkUsesLookup(doc, formUuid, operation, other) ||
			other.target?.kind !== "expression" ||
			!sameCaseOperationTargetIdentity(target, other.target)
		)
			continue;
		opening ??= caseOperationExpressionSnapshotTypes(doc, formUuid).get(
			operation.uuid,
		)?.links;
		if ((opening?.get(index) ?? other.targetType) === link.targetType)
			return true;
	}
	return false;
}

/** A guarded ID must resolve or the whole submission fails. A direct
 * formula or a worker lookup without a restored row can submit an empty ID. */
export function caseLinkCanClear(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	link: CaseOperationLink,
): boolean {
	if (link.target === null || link.target.kind === "worker-record") return true;
	if (caseLinkUsesLookup(doc, formUuid, operation, link))
		return !lookupHasGuard(doc, formUuid, operation, link);
	if (link.target.kind !== "expression" || !link.keepTargetId) return false;

	const openingValues = new Map<Uuid, IdSupply>();
	function supply(output: Expression): IdSupply {
		if (output.kind === "coalesce") {
			for (const value of output.values) {
				const result = supply(value);
				if (result !== "id-or-empty") return result;
			}
			return "id-or-empty";
		}
		if (output.kind === "concat") {
			const parts = output.parts.map(supply);
			return parts.includes("id") ? "id" : alternatives(parts);
		}
		if (output.kind === "if") {
			const { cond, then, else: otherwise } = output;
			if (alwaysTrue(cond)) return supply(then);
			if (cond.kind === "match-none") return supply(otherwise);
			return alternatives([
				cond.kind === "eq" && testedAnswer(then, cond) ? "id" : supply(then),
				cond.kind === "neq" && testedAnswer(otherwise, cond)
					? "id"
					: supply(otherwise),
			]);
		}
		if (output.kind === "switch")
			return alternatives([
				...output.cases.map(({ then }) => supply(then)),
				supply(output.fallback),
			]);
		if (output.kind === "call" && createsFreshCaseId(output)) return "id";
		if (output.kind === "call" && output.fn === "cond") {
			const possible: IdSupply[] = [];
			for (let i = 0; i < output.args.length; i += 2) {
				const test = output.args[i];
				const branch = output.args[i + 1];
				if (!branch) possible.push(supply(test));
				else if (test.kind !== "match-none") possible.push(supply(branch));
				if (alwaysTrue(test)) break;
			}
			return alternatives(possible);
		}
		if (output.kind !== "term") return "unchecked";
		const term = output.term;
		switch (term.kind) {
			case "literal":
				if (term.value === null || term.value === "") return "id-or-empty";
				return normalizeCaseScalarTextValue(String(term.value)) === ""
					? "unchecked"
					: "id";
			case "session-datum":
				return datumSupply(term.datum, openingValues);
			case "selected-case-row-id":
			case "choice":
				return "id";
			case "prop":
				if (term.property !== "case_id") return "unchecked";
				return term.via === undefined || term.via.kind === "self"
					? restoredIdSupply(doc, formUuid)
					: "id-or-empty";
			case "form-case": {
				if (term.property !== "case_id") return "unchecked";
				const menu = moduleUuidOfForm(doc, formUuid);
				if (!menu || term.caseType !== doc.modules[menu]?.caseType)
					return "id-or-empty";
				return doc.forms[formUuid]?.type === "registration"
					? "id"
					: restoredIdSupply(doc, formUuid);
			}
			case "field":
				// A concrete answer change does not trigger an absolute
				// wildcard read. Even a required answer can leave the index
				// holding the blank value calculated when the form opened.
				if (term.role || term.filters || term.rootWildcard) return "unchecked";
				return answerSupply(
					doc,
					formUuid,
					operation.forEach?.repeat,
					term.uuid,
				);
			default:
				return "unchecked";
		}
	}
	const values = doc.forms[formUuid]?.computedDatums;
	if (!values?.length) return supply(link.target.expr) !== "id";

	// CommCareSession.setComputedDatum keeps the calculated text, including
	// spaces. Each entry computes its own values in order. The shared form
	// reads them by the original keys, even when the entry's UUIDs differ.
	const byKey = new Map(values.map((row) => [row.key, row.uuid]));
	for (const entry of Object.values(doc.forms)) {
		if (formContentUuid(doc, entry.uuid) !== formUuid) continue;
		openingValues.clear();
		for (const row of entry.computedDatums ?? []) {
			const value = supply(row.value);
			openingValues.set(row.uuid, value);
			const shared = byKey.get(row.key);
			if (shared) openingValues.set(shared, value);
		}
		if (supply(link.target.expr) !== "id") return true;
	}
	return false;
}

/** Give consumers of a standalone operation its form's lookup behavior.
 * This is a projection. Loading a saved app never rewrites its links. */
export function operationWithSharedLookups(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
): CaseOperation {
	if (
		operation.action !== "own" ||
		!operation.links?.some(linkRequiresTypeGuard) ||
		!formSelectsSeveralCases(doc, formUuid)
	)
		return operation;
	return {
		...operation,
		links: operation.links.map((link) =>
			linkRequiresTypeGuard(link)
				? { ...link, nativeIndex: "lookup" as const }
				: link,
		),
	};
}
