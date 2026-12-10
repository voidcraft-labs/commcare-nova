import type { Draft } from "immer";
import { caseOperationArmHolds } from "@/lib/doc/caseOperationArms";
import { caseWriteIdOf, caseWriteKeyId } from "@/lib/doc/caseWriteKeys";
import { spliceAfter, spliceEntryAfter } from "@/lib/doc/mutations/sequence";
import type { BlueprintDoc, Mutation, MutationResult } from "@/lib/doc/types";
import {
	CASE_FACET_OF_ONLY_IF_CHANGED,
	caseChangeGroupsAfterOperationMove,
	caseOperationSchema,
	caseWriteValueField,
	type Form,
	linkKeepsSavedTargetId,
	type Uuid,
} from "@/lib/domain";
import { routeContainsForm } from "@/lib/domain/listedForms";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import { replaceMediaLanguageEntry } from "@/lib/domain/multimedia";
import {
	editNavigationDefaultFiles,
	editNavigationInLanguage,
} from "@/lib/domain/navigationMedia";
import { applyFormEntryChange } from "../formEntryMutations";
import { cascadeDeleteForm, dropCaseListRegistrationsNaming } from "./helpers";
import { postSubmitBefore, reconcilePostSubmitWithMenuShape } from "./modules";

/**
 * Form mutations — fine-grained only.
 *
 * `renameForm` maps to the form's `name` field (the only user-editable
 * free-form display label on a form). Its semantic `id` remains unchanged.
 *
 * Wholesale-swap semantics (e.g. replacing a form's entire field subtree)
 * are expressed by composing `updateForm + removeField × N + addField × M`
 * at the agent-stream mutation mapper — this reducer has no dedicated
 * wholesale kind and stays focused on a single fine-grained operation
 * per case.
 */
/**
 * Reorder one case operation within the form's sequence.
 *
 * `caseOperations` is the sequence, so this is `spliceAfter` over objects
 * rather than uuids. The commit guard rejects a missing anchor; the reducer
 * remains total by leaving the sequence unchanged if unguarded input somehow
 * names one, never by changing that request into append.
 */
function spliceOperation<T extends { uuid: string }>(
	operations: readonly T[],
	uuid: string,
	after: string | null,
): T[] {
	const moving = operations.find((op) => op.uuid === uuid);
	if (moving === undefined) return [...operations];
	const rest = operations.filter((op) => op.uuid !== uuid);
	if (after === null) return [moving, ...rest];
	const at = rest.findIndex((op) => op.uuid === after);
	if (at < 0) return [...operations];
	return [...rest.slice(0, at + 1), moving, ...rest.slice(at + 1)];
}

/** Move one logical member after another without converting a missing anchor
 * into append. Live admission rejects that input; replay stays total by
 * leaving the sequence unchanged. */
function spliceNamedAfter<T>(
	items: readonly T[],
	key: string,
	after: string | null,
	keyOf: (item: T) => string,
): T[] {
	const moving = items.find((item) => keyOf(item) === key);
	if (moving === undefined) return [...items];
	const rest = items.filter((item) => keyOf(item) !== key);
	if (after === null) return [moving, ...rest];
	const at = rest.findIndex((item) => keyOf(item) === after);
	if (at < 0) return [...items];
	return [...rest.slice(0, at + 1), moving, ...rest.slice(at + 1)];
}

/**
 * "Every time" has one spelling per form type. An open condition that is
 * `match-all` means a registration opens its case on every submission, which
 * is what an absent one means, so it is stored absent; so is a close form's
 * `match-all` close condition. A registration's close condition keeps
 * `match-all`, because there absent means "never close" and `match-all` is
 * "close every time".
 */
function storeEveryTimeAsAbsent(form: Draft<Form>): void {
	if (form.openCondition?.kind === "match-all") delete form.openCondition;
	if (form.type === "close" && form.closeCondition?.kind === "match-all")
		delete form.closeCondition;
}

export function applyFormMutation(
	draft: Draft<BlueprintDoc>,
	mut: Extract<
		Mutation,
		{
			kind:
				| "addForm"
				| "removeForm"
				| "moveForm"
				| "renameForm"
				| "updateForm"
				| "setFormMedia"
				| "addFormLink"
				| "updateFormLink"
				| "removeFormLink"
				| "moveFormLink"
				| "setFormOtherwise";
		}
	>,
): MutationResult {
	switch (mut.kind) {
		// ── After-submit links ─────────────────────────────────────────
		// `formLinks` IS the sequence (array position), so add and move are
		// `spliceEntryAfter`: total, idempotent, and a missing anchor leaves
		// the sequence unchanged rather than becoming append. The slot is
		// deleted when the last link goes; `[]` is not a state. None of the
		// four touches `otherwise` or `postSubmit`: the planners
		// (`lib/doc/formLinkMutations.ts`) pair each batch with the
		// after-submit it needs, and the gate refuses what they leave.
		case "addFormLink": {
			const form = draft.forms[mut.formUuid];
			if (!form) return;
			const links = form.formLinks ?? [];
			// Replay idempotence: the same add applied twice lands once.
			if (links.some((link) => link.uuid === mut.link.uuid)) return;
			// CLONE, never alias: the payload must not become part of a frozen
			// produced state that a later `updateFormLink` in the same batch
			// then edits in place.
			form.formLinks = spliceEntryAfter(
				links,
				structuredClone(mut.link),
				mut.after,
			);
			return;
		}
		case "updateFormLink": {
			const form = draft.forms[mut.formUuid];
			const link = form?.formLinks?.find(
				(candidate) => candidate.uuid === mut.uuid,
			);
			if (link === undefined) return;
			// Key-by-key: `null` / `undefined` deletes the slot (only the
			// clearable `condition` / `datums` can arrive nullable); any other
			// value sets a clone of it.
			const target = link as unknown as Record<string, unknown>;
			for (const [key, value] of Object.entries(mut.patch)) {
				if (value === null || value === undefined) delete target[key];
				else target[key] = structuredClone(value);
			}
			return;
		}
		case "removeFormLink": {
			const form = draft.forms[mut.formUuid];
			if (!form) return;
			const links = (form.formLinks ?? []).filter(
				(link) => link.uuid !== mut.uuid,
			);
			if (links.length === 0) delete form.formLinks;
			else form.formLinks = links;
			return;
		}
		case "moveFormLink": {
			const form = draft.forms[mut.formUuid];
			const links = form?.formLinks;
			const link = links?.find((candidate) => candidate.uuid === mut.uuid);
			if (form === undefined || links === undefined || link === undefined) {
				return;
			}
			form.formLinks = spliceEntryAfter(links, link, mut.after);
			return;
		}
		case "setFormOtherwise": {
			// The otherwise is one slot, set whole; `null` deletes it.
			const form = draft.forms[mut.formUuid];
			if (!form) return;
			if (mut.otherwise === null) delete form.otherwise;
			// CLONE, never alias, for the reason `addFormLink` gives.
			else form.otherwise = structuredClone(mut.otherwise);
			return;
		}
		case "addForm": {
			if (draft.modules[mut.moduleUuid] === undefined) return;
			const destination = draft.formOrder[mut.moduleUuid] ?? [];
			if (
				mut.after !== undefined &&
				mut.after !== null &&
				(mut.after === mut.form.uuid || !destination.includes(mut.after))
			)
				return;
			const { uuid } = mut.form;
			// Cloned: `updateForm` edits the stored form in place, so the payload
			// must not be the object it edits — same reason `addModule` clones.
			draft.forms[uuid] = structuredClone(mut.form);
			draft.fieldOrder[uuid] = [];
			// The membership array IS the sequence, so the add splices.
			draft.formOrder[mut.moduleUuid] = spliceAfter(
				draft.formOrder[mut.moduleUuid] ?? [],
				uuid,
				mut.after,
			);
			return;
		}
		case "removeForm": {
			if (draft.forms[mut.uuid] === undefined) return;
			// Find which module owns this form, remove from its order. Every
			// module whose case list offered this form, its own and any other,
			// stops offering it in the same step, so no slot names a form that
			// is gone.
			for (const [modUuid, formList] of Object.entries(draft.formOrder)) {
				const idx = formList.indexOf(mut.uuid);
				if (idx !== -1) {
					formList.splice(idx, 1);
					draft.formOrder[modUuid as keyof typeof draft.formOrder] = formList;
					break;
				}
			}
			dropCaseListRegistrationsNaming(draft, new Set([mut.uuid]));
			dropListedFormSettings(draft, mut.uuid);
			cascadeDeleteForm(draft as unknown as BlueprintDoc, mut.uuid);
			return;
		}
		case "moveForm": {
			const form = draft.forms[mut.uuid];
			if (form === undefined) return;
			if (draft.modules[mut.toModuleUuid] === undefined) return;
			const destination = draft.formOrder[mut.toModuleUuid] ?? [];
			// Resolve placement before removing source membership. A stale anchor
			// must leave the whole move unchanged instead of orphaning the form.
			if (
				mut.after !== null &&
				(mut.after === mut.uuid || !destination.includes(mut.after))
			)
				return;
			// The form's module is a fact its destination reads.
			const before = postSubmitBefore(draft, [mut.uuid]);
			// Leave whatever module currently holds it, then land in the target's
			// sequence at the named placement. Same-module and cross-module are one
			// path: the source removal is a no-op when the source IS the target,
			// because `spliceAfter` removes the uuid before re-inserting it.
			// A form that leaves its module leaves that module's case list too
			// where the module offered it after an empty search: it becomes a
			// menu form of its destination. A same-module reorder keeps the slot,
			// and a list that always offers the form follows it by identity.
			for (const [modUuid, formList] of Object.entries(draft.formOrder)) {
				if (modUuid === mut.toModuleUuid) continue;
				const idx = formList.indexOf(mut.uuid);
				if (idx !== -1) {
					formList.splice(idx, 1);
					dropListedFormSettings(draft, mut.uuid);
					clearCaseListRegistrationNaming(draft, modUuid, mut.uuid);
				}
			}
			draft.formOrder[mut.toModuleUuid] = spliceAfter(
				draft.formOrder[mut.toModuleUuid] ?? [],
				mut.uuid,
				mut.after,
			);
			// A route’s exclusions are stored in source order so an exported
			// route and the same route read back after a reorder stay identical.
			for (const route of Object.values(draft.modules)) {
				const shared = route.formsFromMenu;
				if (
					shared?.menuUuid !== mut.toModuleUuid ||
					!shared.excludedFormUuids?.includes(mut.uuid)
				)
					continue;
				const excluded = new Set(shared.excludedFormUuids);
				shared.excludedFormUuids = draft.formOrder[mut.toModuleUuid].filter(
					(uuid) => excluded.has(uuid),
				);
			}

			// A form target names its form AND the module that holds it (the
			// wire addresses `form_id` inside `form_module_id`), so every link
			// pointing at this form, a destination or an otherwise, follows it
			// across modules: the pair stays the one thing it is, "go to this
			// form". A `this-form` target names no module, so it needs no
			// rewrite. A same-module move rewrites nothing; replaying the move
			// is idempotent.
			for (const other of Object.values(draft.forms)) {
				const targets = (other.formLinks ?? []).map((link) => link.target);
				if (other.otherwise?.kind === "link") {
					targets.push(other.otherwise.target);
				}
				for (const target of targets) {
					if (
						target.type === "form" &&
						target.formUuid === mut.uuid &&
						!routeContainsForm(draft, target.moduleUuid, target.formUuid)
					) {
						target.moduleUuid = mut.toModuleUuid;
					}
				}
			}
			reconcilePostSubmitWithMenuShape(draft, before);
			return;
		}
		case "renameForm": {
			const form = draft.forms[mut.uuid];
			if (form) form.name = mut.newId;
			return;
		}
		case "updateForm": {
			if (mut.entryChange)
				applyFormEntryChange(draft, mut.uuid, mut.entryChange);
			const form = draft.forms[mut.uuid];
			if (!form) return;
			// Apply the patch key-by-key: a `null` (the wire representation of a
			// clear — JSON drops `undefined`, so a cleared optional slot crosses
			// the persistence wire as `null`) or `undefined` (an in-memory clear)
			// DELETES the slot; any other value sets it. The patch schema admits
			// `null` only on the clearable (optional) slots, so a required slot
			// can never reach here as `null`.
			const target = form as unknown as Record<string, unknown>;
			for (const [key, value] of Object.entries(mut.patch)) {
				if (value === null || value === undefined) delete target[key];
				else target[key] = value;
			}
			storeEveryTimeAsAbsent(form);
			const operations = form.caseOperations ?? [];
			const operation = (
				uuid: NonNullable<typeof mut.caseOperationPatch>["uuid"],
			) => operations.find((candidate) => candidate.uuid === uuid);
			const applyPatch = (
				target: Record<string, unknown>,
				patch: Record<string, unknown>,
			) => {
				for (const [key, value] of Object.entries(patch)) {
					if (value === null || value === undefined) delete target[key];
					else target[key] = value;
				}
			};
			/* Existing-operation edits have one final identity-keyed payload.
			 * Scalar, member, and member-order edits each touch only their named
			 * merge unit; no whole-operation fallback accompanies them. */
			const semantic = mut.caseOperationPatch;
			if (semantic !== undefined) {
				switch (semantic.operation) {
					case "update": {
						const index = operations.findIndex(
							(candidate) => candidate.uuid === semantic.uuid,
						);
						const current = operations[index];
						if (current === undefined) return;
						const prospective = {
							...current,
							action: semantic.targetAction,
						} as Record<string, unknown>;
						const patch = semantic.patch as Record<string, unknown>;
						applyPatch(prospective, patch);
						if (
							prospective.action !== "create" ||
							(prospective.caseType !== current.caseType &&
								!Object.hasOwn(patch, "typeCalculation"))
						)
							delete prospective.typeCalculation;
						if (
							prospective.action !== "create" ||
							(prospective.caseType !== current.caseType &&
								!Object.hasOwn(patch, "typeChoice"))
						)
							delete prospective.typeChoice;
						if (
							prospective.action !== "create" ||
							(prospective.caseType !== current.caseType &&
								!Object.hasOwn(patch, "typeExpression"))
						)
							delete prospective.typeExpression;
						if (prospective.action !== "create")
							delete prospective.ownerAfterCreate;
						if (
							prospective.action !== "update" &&
							prospective.action !== "create"
						) {
							delete prospective.retypeExpression;
							delete prospective.retypeCondition;
						}
						if (
							(prospective.action !== "update" &&
								prospective.action !== "create") ||
							(Object.hasOwn(patch, "rename") &&
								!Object.hasOwn(patch, "renameCondition") &&
								(patch.rename === null || patch.rename === undefined))
						)
							delete prospective.renameCondition;
						// Saving a name or owner only when changed means nothing once
						// the patch stops saving that name or owner. A flag the patch
						// itself sets stays for the gate to judge.
						for (const [flag, facet] of Object.entries(
							CASE_FACET_OF_ONLY_IF_CHANGED,
						))
							if (
								Object.hasOwn(patch, facet) &&
								(patch[facet] === null || patch[facet] === undefined) &&
								patch[flag] !== true
							)
								delete prospective[flag];
						// A slot the destination action has no place for (a create's
						// type calculation on an update, a link or a guard's type
						// calculation on a close) goes with the action that held it.
						for (const key of Object.keys(prospective))
							if (!caseOperationArmHolds(semantic.targetAction, key))
								delete prospective[key];
						// What is left can still lack a slot the action needs (a
						// create with no name). Nothing changes, and the refusal
						// stops the batch at the gate rather than committing the
						// rest of it without this edit.
						const parsed = caseOperationSchema.safeParse(prospective);
						if (!parsed.success)
							return {
								refused: "case-operation-incomplete",
								formUuid: mut.uuid,
								operationUuid: semantic.uuid,
							};
						operations[index] = parsed.data;
						form.caseOperations = operations;
						return;
					}
					case "add-write": {
						const current = operation(semantic.uuid);
						if (current === undefined) return;
						const writes = current.writes ?? [];
						const added = caseWriteIdOf(semantic.value);
						if (writes.some((write) => caseWriteIdOf(write) === added)) {
							return;
						}
						const anchor =
							semantic.after === undefined || semantic.after === null
								? semantic.after
								: caseWriteKeyId(semantic.after);
						const index =
							anchor === undefined
								? writes.length
								: anchor === null
									? 0
									: writes.findIndex(
											(write) => caseWriteIdOf(write) === anchor,
										) + 1;
						if (
							index === 0 &&
							semantic.after !== undefined &&
							semantic.after !== null
						)
							return;
						// CLONE, never alias. A mutation is a durable event that is
						// applied more than once — the saga derives a prospective doc
						// and the guarded commit re-applies the same batch onto the
						// fresh one. Splicing the payload object itself in makes it
						// part of a produced state, which Immer freezes; the next
						// apply's `update-write` then assigns to a frozen object and
						// the whole save 500s.
						writes.splice(index, 0, structuredClone(semantic.value));
						current.writes = writes;
						form.caseOperations = operations;
						return;
					}
					case "update-write": {
						const current = operation(semantic.uuid);
						const key = caseWriteKeyId(semantic.key);
						const write = current?.writes?.find(
							(candidate) => caseWriteIdOf(candidate) === key,
						);
						if (write === undefined) return;
						applyPatch(
							write as unknown as Record<string, unknown>,
							semantic.patch as Record<string, unknown>,
						);
						if (
							semantic.patch.value !== undefined &&
							semantic.patch.requiresPresentAnswer === undefined &&
							write.requiresPresentAnswer &&
							caseWriteValueField(write.value)?.link !== false
						)
							delete write.requiresPresentAnswer;
						form.caseOperations = operations;
						return;
					}
					case "remove-write": {
						const current = operation(semantic.uuid);
						if (current === undefined) return;
						const key = caseWriteKeyId(semantic.key);
						const writes = (current.writes ?? []).filter(
							(write) => caseWriteIdOf(write) !== key,
						);
						if (writes.length === 0) delete current.writes;
						else current.writes = writes;
						form.caseOperations = operations;
						return;
					}
					case "move-write": {
						const current = operation(semantic.uuid);
						if (current === undefined) return;
						const writes = current.writes ?? [];
						current.writes = spliceNamedAfter(
							writes,
							caseWriteKeyId(semantic.key),
							semantic.after === null ? null : caseWriteKeyId(semantic.after),
							caseWriteIdOf,
						);
						form.caseOperations = operations;
						return;
					}
					case "add-link": {
						const current = operation(semantic.uuid);
						if (current === undefined) return;
						const links = current.links ?? [];
						if (
							links.some(
								(link) => link.identifier === semantic.value.identifier,
							)
						) {
							return;
						}
						const index =
							semantic.after === undefined
								? links.length
								: semantic.after === null
									? 0
									: links.findIndex(
											(link) => link.identifier === semantic.after,
										) + 1;
						if (
							index === 0 &&
							semantic.after !== undefined &&
							semantic.after !== null
						)
							return;
						// Cloned for the same reason `add-write` clones: the payload
						// must not become part of a frozen produced state that a later
						// apply of this same batch then tries to edit in place.
						links.splice(index, 0, structuredClone(semantic.value));
						current.links = links;
						form.caseOperations = operations;
						return;
					}
					case "update-link": {
						const current = operation(semantic.uuid);
						const link = current?.links?.find(
							(candidate) => candidate.identifier === semantic.identifier,
						);
						if (link === undefined) return;
						/* The type, target and relationship are required slots, and
						 * `target: null` is the authored unlink intent, not the
						 * persistence representation of clearing an optional slot.
						 * Assign these keys directly so a granular unlink remains a
						 * complete CaseOperationLink and composes with concurrent edits
						 * to its type or relationship. The relationship question and
						 * the saved-ID flag are optional: `null` drops them. */
						const previous = link.target === null ? null : { ...link.target };
						const { keepTargetId, relationshipQuestion, ...slots } =
							semantic.patch;
						for (const [key, value] of Object.entries(slots)) {
							if (value !== undefined) {
								(link as unknown as Record<string, unknown>)[key] = value;
							}
						}
						if (relationshipQuestion === null) delete link.relationshipQuestion;
						else if (relationshipQuestion !== undefined)
							link.relationshipQuestion = relationshipQuestion;
						if (keepTargetId === true) link.keepTargetId = true;
						else if (
							keepTargetId === null ||
							!linkKeepsSavedTargetId(previous, link.target)
						)
							delete link.keepTargetId;
						form.caseOperations = operations;
						return;
					}
					case "remove-link": {
						const current = operation(semantic.uuid);
						if (current === undefined) return;
						const links = (current.links ?? []).filter(
							(link) => link.identifier !== semantic.identifier,
						);
						if (links.length === 0) delete current.links;
						else current.links = links;
						form.caseOperations = operations;
						return;
					}
					case "move-link": {
						const current = operation(semantic.uuid);
						if (current === undefined) return;
						const links = current.links ?? [];
						current.links = spliceNamedAfter(
							links,
							semantic.identifier,
							semantic.after,
							(link) => link.identifier,
						);
						form.caseOperations = operations;
						return;
					}
					case "move": {
						const current = operation(semantic.uuid);
						if (current === undefined) return;
						// `caseOperations` IS the sequence, so the move reorders it.
						form.caseOperations = spliceOperation(
							operations,
							semantic.uuid,
							semantic.after,
						);
						const groups = caseChangeGroupsAfterOperationMove(
							form,
							form.caseOperations,
						);
						if (groups) form.caseChangeGroups = groups;
						return;
					}
				}
			}

			const change = mut.caseOperationChange;
			if (change === undefined) return;
			switch (change.operation) {
				case "add":
					if (
						!operations.some(
							(operation) => operation.uuid === change.value.uuid,
						)
					) {
						// CLONE, never alias. This batch is applied more than once —
						// the saga derives a prospective document and the guarded
						// commit re-applies onto the freshly loaded one — and Immer
						// freezes what `produce` returns. Pushing the payload itself
						// makes the durable event part of a frozen document, so the
						// SECOND apply's granular edits assign to a frozen object and
						// the save 500s. Worse, the first apply's later mutations write
						// THROUGH the alias into the event: the stored `add` ends up
						// carrying links and writes it never authored.
						// The own arm is always the first change (`CASE_OWN_OPERATION`
						// reason `position`), so it lands at the front; every other
						// add appends, and a `move` places it.
						if (change.value.action === "own")
							operations.unshift(structuredClone(change.value));
						else operations.push(structuredClone(change.value));
						form.caseOperations = operations;
					}
					return;
				case "remove": {
					const index = operations.findIndex(
						(operation) => operation.uuid === change.uuid,
					);
					if (index !== -1) operations.splice(index, 1);
					if (operations.length === 0) delete form.caseOperations;
					else form.caseOperations = operations;
					return;
				}
			}
			return;
		}
		case "setFormMedia": {
			const registration =
				mut.registrationOf === undefined
					? undefined
					: draft.modules[mut.registrationOf]?.caseListRegistrationForm;
			const carrier =
				mut.registrationOf === undefined
					? draft.forms[mut.uuid]
					: registration?.formUuid === mut.uuid
						? registration
						: undefined;
			if (!carrier) return;
			if (mut.useDefaultFile !== undefined)
				editNavigationDefaultFiles(carrier, mut.useDefaultFile);
			if (mut.languageEntry !== undefined && mut.language) {
				replaceMediaLanguageEntry(carrier, mut.language, mut.languageEntry);
				return;
			}
			if (mut.language !== undefined)
				editNavigationInLanguage(
					carrier,
					mut,
					mut.language,
					effectiveAppLocalization(draft.localization),
				);
			else {
				if (mut.icon === null) delete carrier.icon;
				else if (mut.icon !== undefined) carrier.icon = mut.icon;
				if (mut.audioLabel === null) delete carrier.audioLabel;
				else if (mut.audioLabel !== undefined)
					carrier.audioLabel = mut.audioLabel;
			}
			return;
		}
	}
}

/** Delete `moduleUuid`'s `after-empty-search` slot when it names
 * `formUuid`, the form leaving the module. */
function clearCaseListRegistrationNaming(
	draft: Draft<BlueprintDoc>,
	moduleUuid: string,
	formUuid: string,
): void {
	const slot = draft.modules[moduleUuid]?.caseListRegistrationForm;
	if (slot?.kind === "after-empty-search" && slot.formUuid === formUuid) {
		delete draft.modules[moduleUuid]?.caseListRegistrationForm;
	}
}

/** A removed or moved form leaves the routes of its old owner, including its
 * previously hidden links. The form keeps its own link when it moves. */
function dropListedFormSettings(doc: Draft<BlueprintDoc>, uuid: Uuid): void {
	for (const menu of Object.values(doc.modules)) {
		const source = menu.formsFromMenu;
		if (!source) continue;
		if (source.excludedFormUuids?.includes(uuid)) {
			const kept = source.excludedFormUuids.filter((id) => id !== uuid);
			if (kept.length) source.excludedFormUuids = kept;
			else delete source.excludedFormUuids;
		}
		if (source.entryPoints?.some((row) => row.formUuid === uuid)) {
			const kept = source.entryPoints.filter((row) => row.formUuid !== uuid);
			if (kept.length) source.entryPoints = kept;
			else delete source.entryPoints;
		}
	}
}
