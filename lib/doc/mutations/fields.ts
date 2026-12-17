import { current, type Draft, isDraft, original } from "immer";
import { holdsUserRepeat } from "@/lib/doc/groupFieldLists";
import { spliceAfter, spliceEntryAfter } from "@/lib/doc/mutations/sequence";
import type {
	BlueprintDocShape,
	Mutation,
	MutationResult,
	Uuid,
} from "@/lib/doc/types";
import {
	type Field,
	fieldKindDeclaresKey,
	fieldKinds,
	fieldSchema,
	groupBornFieldList,
	isContainer,
	isRepresentableConversion,
	pickFieldKeysForKind,
	reconcileFieldForKind,
} from "@/lib/domain";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import {
	editMediaInLanguage,
	type Media,
	replaceMediaLanguageEntry,
} from "@/lib/domain/multimedia";
import { formSubmissionLayout } from "@/lib/domain/submissionLayout";
import { deepEqual } from "../deepEqual";
import {
	cascadeDeleteField,
	findContainingForm,
	findFieldParent,
} from "./helpers";

/** Replay restores untouched slots from the original field until the
 * batch assigns a whole new field. A new Immer recipe for a pending
 * suffix must not reset that boundary. */
export interface FieldBatch {
	readonly base: BlueprintDocShape;
	readonly replaced: Set<Uuid>;
	readonly admitting: boolean;
}

/**
 * Field mutations:
 *   - addField, updateField: simple entity-level edits
 *   - removeField: cascade delete subtree
 *   - moveField: same-form reorder/reparent with identity unchanged
 *   - convertField: kind conversion
 */
export function applyFieldMutation(
	draft: Draft<BlueprintDocShape>,
	mut: Extract<
		Mutation,
		{
			kind:
				| "addField"
				| "removeField"
				| "moveField"
				| "updateField"
				| "convertField"
				| "setFieldMedia"
				| "addOption"
				| "updateOption"
				| "removeOption"
				| "moveOption";
		}
	>,
	batch?: FieldBatch,
): MutationResult {
	switch (mut.kind) {
		case "addField": {
			const parentField = draft.fields[mut.parentUuid];
			if (
				draft.forms[mut.parentUuid] === undefined &&
				(parentField === undefined || !isContainer(parentField))
			)
				return;
			const order = draft.fieldOrder[mut.parentUuid] ?? [];
			// Refuse stale placement before materializing an entity or catalog writer.
			if (mut.after != null && !order.includes(mut.after)) return;
			// Cloned: `updateField` edits the stored field in place, and the payload
			// must not be the object it edits — a second apply of the same batch
			// would be assigning to a frozen produced state.
			const field = structuredClone(mut.field);
			// `after` absent appends, `null` puts it first — the two are distinct
			// so "add at the top" survives the wire, where JSON drops `undefined`.
			draft.fieldOrder[mut.parentUuid] = spliceAfter(
				draft.fieldOrder[mut.parentUuid] ?? [],
				field.uuid,
				mut.after,
			);
			draft.fields[field.uuid] = field;
			batch?.replaced.add(field.uuid);
			// If the new field is a container, pre-seed its order slot so
			// child insertions have a valid parent to target immediately.
			if (isContainer(field)) {
				draft.fieldOrder[field.uuid] ??= [];
			}
			return;
		}
		case "updateField": {
			const field = draft.fields[mut.uuid];
			if (!field) return;
			const liveField = isDraft(field) ? current(field) : field;
			const previousField = !batch
				? isDraft(field)
					? (original(field) ?? field)
					: field
				: batch.replaced.has(mut.uuid)
					? liveField
					: (batch.base.fields[mut.uuid] ?? liveField);
			// Identity + kind guard. `mut.targetKind` is the kind the caller
			// constructed the patch against. If the field's actual kind has
			// drifted (e.g. a `convertField` ran between mutation construction
			// and dispatch in a parallel batch), the patch's allowed keys no
			// longer match the field — skip the stale mutation rather than
			// merging keys that don't apply to the current kind.
			if (field.kind !== mut.targetKind) {
				console.warn(
					`updateField: skipped a stale patch for ${mut.uuid}, the patch was built for a "${mut.targetKind}" field, but the field is now a "${field.kind}". The field probably converted kind between when this update was queued and when it ran. Re-read the field, rebuild the patch, and try again.`,
				);
				return;
			}
			// Construct the complete prospective entity without mutating the
			// draft. A patch `null` clears an optional slot; required `id` is
			// non-nullable in the mutation schema.
			const spread: Record<string, unknown> = { ...field };
			for (const [key, value] of Object.entries(mut.patch)) {
				if (value === null) {
					delete spread[key];
				} else {
					spread[key] = value;
				}
			}
			// Filter the result through `pickFieldKeysForKind` before
			// parsing. The type-level discriminator on `targetKind` catches
			// cross-kind patches at compile time, but the repeat kind has an
			// inner `repeat_mode` discriminator the per-kind partial schema
			// can't guard: a patch that switches `count_bound →
			// user_controlled` leaves the previous mode's `repeat_count` key
			// behind, and the strict per-variant schema would reject it. The
			// filter dispatches on the merged result's `repeat_mode` so a
			// mode-switch picks up the destination variant's key set,
			// dropping the stale slot. For non-repeat kinds the filter is
			// a tight no-op (the picked key set covers every key the merge
			// can carry) — defense-in-depth without a meaningful cost.
			const merged = pickFieldKeysForKind(spread, mut.targetKind);
			const result = fieldSchema.safeParse(merged);
			// A patched question its kind cannot hold changes nothing, and the
			// refusal stops the batch at the gate rather than committing the
			// rest of it without this edit. Throwing here instead would crash
			// a replay inside `store.applyMany()`.
			if (!result.success)
				return { refused: "field-patch-invalid", fieldUuid: mut.uuid };
			// Zod returns a deep clone. Restore every unpatched slot from the
			// already-valid previous field so Immer's structural-sharing contract
			// remains precise: an update to one slot must not make calculate,
			// label, options, or any other untouched nested value look edited to
			// per-field subscribers. Destination-mode filtering above still wins:
			// keys that disappeared from the parsed result are never restored.
			const nextField = result.data as Field;
			const nextRecord = nextField as unknown as Record<string, unknown>;
			const previousRecord = previousField as unknown as Record<
				string,
				unknown
			>;
			const patchedKeys = new Set(Object.keys(mut.patch));
			let refusal: MutationResult;
			const live = liveField as unknown as Record<string, unknown>;
			for (const key of Object.keys(nextRecord)) {
				if (!patchedKeys.has(key) && Object.hasOwn(previousRecord, key)) {
					// Older saved batches can have restored a stale choice list,
					// media or placement here. Preserve the exact replay while
					// refusing new saves that would lose such an edit.
					if (
						batch?.admitting &&
						liveField !== previousField &&
						!deepEqual(live[key], previousRecord[key])
					) {
						refusal = {
							refused: "field-patch-overwrites-edit",
							fieldUuid: mut.uuid,
							slot: key,
						};
					}
					nextRecord[key] = previousRecord[key];
				}
			}

			// Install only after the complete prospective field has passed its
			// strict schema. UUID-backed field references need no rewrite: their
			// text projection immediately resolves through this field's new id.
			// `appliedBatch` has already applied the batch's complete
			// simultaneous case-property relation to every batch-start carrier;
			// this scalar install must never launch a second sequential cascade.
			draft.fields[mut.uuid] = nextField;
			batch?.replaced.add(mut.uuid);
			return refusal;
		}
		case "removeField": {
			if (draft.fields[mut.uuid] === undefined) return;
			const parent = findFieldParent(draft, mut.uuid);
			if (parent) {
				const order = draft.fieldOrder[parent.parentUuid];
				if (order) {
					order.splice(parent.index, 1);
					draft.fieldOrder[parent.parentUuid] = order;
				}
			}
			cascadeDeleteField(draft, mut.uuid);
			// An answer placed in a group that left the form returns to its own
			// question's group.
			for (const remaining of Object.values(draft.fields)) {
				const parent = remaining.submissionPlacement?.parent;
				if (parent !== undefined && draft.fields[parent] === undefined)
					delete remaining.submissionPlacement;
			}
			return;
		}
		case "moveField": {
			const field = draft.fields[mut.uuid];
			if (!field || mut.after === mut.uuid) return;
			const doc = draft;
			const form = findContainingForm(doc, mut.uuid);
			const layout =
				form === undefined ? undefined : formSubmissionLayout(doc, form);
			// Where the answer is submitted before the move: its own group on
			// screen, or the group it names.
			const submitted = layout?.parents.get(mut.uuid);
			// A placement names the group that holds the answer, and only a group
			// other than the question's own on screen. The answer's place among
			// that group's values is the one CommCare HQ's form designer writes
			// (`submissionLayout`), so no move sets a position.
			const placeAnswer = (parent: Uuid | undefined) => {
				const screen = findFieldParent(doc, mut.uuid)?.parentUuid;
				const target = draft.fields[mut.uuid];
				if (target === undefined) return;
				if (parent === undefined || parent === screen)
					delete target.submissionPlacement;
				else target.submissionPlacement = { parent };
			};
			if (mut.where === "submission") {
				if (layout === undefined || !layout.children.has(mut.toParentUuid))
					return;
				placeAnswer(mut.toParentUuid);
				return;
			}
			if (
				mut.after != null &&
				!(draft.fieldOrder[mut.toParentUuid] ?? []).includes(mut.after)
			)
				return;
			// A screen move keeps the answer where it was submitted. An ordinary
			// move carries an answer that stands under its question's group, and
			// keeps one placed in a named group there.
			const preserveSubmitted = () =>
				placeAnswer(
					mut.where === "screen"
						? submitted
						: field.submissionPlacement?.parent,
				);
			// A same-parent move is a pure reorder. A cross-parent move needs
			// the complete destination, subtree, and same-form checks below.
			const currentParent = findFieldParent(draft, mut.uuid);
			if (currentParent?.parentUuid === mut.toParentUuid) {
				draft.fieldOrder[mut.toParentUuid] = spliceAfter(
					draft.fieldOrder[mut.toParentUuid] ?? [],
					mut.uuid,
					mut.after,
				);
				preserveSubmitted();
				return;
			}
			const destIsForm = draft.forms[mut.toParentUuid] !== undefined;
			const destField = draft.fields[mut.toParentUuid];
			const destIsContainer = destField !== undefined && isContainer(destField);
			if (!destIsForm && !destIsContainer) return;

			if (!destIsForm) {
				let insideMovedSubtree = false;
				let cursor: Uuid | undefined = mut.toParentUuid;
				const seen = new Set<Uuid>();
				while (cursor !== undefined && !seen.has(cursor)) {
					if (cursor === mut.uuid) {
						insideMovedSubtree = true;
						break;
					}
					seen.add(cursor);
					const ancestor = findFieldParent(draft, cursor);
					cursor =
						ancestor !== undefined &&
						draft.forms[ancestor.parentUuid] === undefined
							? ancestor.parentUuid
							: undefined;
				}
				if (insideMovedSubtree) {
					console.warn(
						`moveField: skipped moving "${field.id}", the destination container is the field itself or one of its own descendants, and a field can't move inside its own subtree. Pick a destination outside the moved ${field.kind}.`,
						{ uuid: mut.uuid, toParentUuid: mut.toParentUuid },
					);
					return;
				}
			}

			const sourceFormUuid = findContainingForm(draft, mut.uuid);
			const destFormUuid = destIsForm
				? mut.toParentUuid
				: findContainingForm(draft, mut.toParentUuid);
			if (
				sourceFormUuid === undefined ||
				destFormUuid === undefined ||
				sourceFormUuid !== destFormUuid
			) {
				console.warn(
					`moveField: skipped moving "${field.id}", the move couldn't be confirmed to stay within one form (the destination is in a different form, or one end isn't reachable from any form). A field can't move between forms because its references can't follow it across the form boundary; remove the field and recreate it in the other form instead.`,
					{ uuid: mut.uuid, toParentUuid: mut.toParentUuid },
				);
				return;
			}

			const sourceParent = findFieldParent(draft, mut.uuid);
			if (sourceParent) {
				const srcOrder = draft.fieldOrder[sourceParent.parentUuid];
				if (srcOrder) {
					srcOrder.splice(sourceParent.index, 1);
					draft.fieldOrder[sourceParent.parentUuid] = srcOrder;
				}
			}

			draft.fieldOrder[mut.toParentUuid] = spliceAfter(
				draft.fieldOrder[mut.toParentUuid] ?? [],
				mut.uuid,
				mut.after,
			);
			preserveSubmitted();
			return;
		}
		case "convertField": {
			const field = draft.fields[mut.uuid];
			if (!field) return;
			// No-op if the kind is already the target (treat as idempotent).
			if (field.kind === mut.toKind) return;
			// Convertibility gate — the UI gates on this list too, but the
			// reducer is the authoritative second layer. Without it, the
			// `fieldSchema.safeParse` inside `reconcileFieldForKind` will
			// happily accept structurally destructive swaps that Zod cannot
			// detect:
			//   - container → leaf: a group with children becomes a text
			//     entity, leaving `fieldOrder[uuid]` populated with orphan
			//     descendants that walkers + navigation still see.
			//   - leaf → container: a text entity becomes a group with no
			//     `fieldOrder` entry, breaking the "every container has an
			//     order slot" invariant enforced everywhere else.
			// The convertTargets list in each kind's FieldKindMetadata is the
			// single source of truth for which swaps are semantically valid.
			// A pair is representable when either kind lists the other, so the
			// inverse of every offered conversion (an undo) replays.
			if (!isRepresentableConversion(field.kind, mut.toKind)) {
				const allowed = fieldKinds.filter(
					(kind) =>
						kind !== field.kind && isRepresentableConversion(field.kind, kind),
				);
				// `console.warn`, not the structured logger — reducers bundle
				// client-side, where the logger's production path throws (see
				// the moveField guard note).
				console.warn(
					`convertField: skipped converting "${field.id}", a "${field.kind}" field can't convert to "${mut.toKind}".${allowed.length > 0 ? ` Valid targets: ${allowed.join(", ")}.` : ""}`,
					{ uuid: mut.uuid, validTargets: allowed },
				);
				return;
			}
			const reconciled = reconcileFieldForKind(field, mut.toKind, {
				...(mut.optionsSource !== undefined && {
					optionsSource: mut.optionsSource,
				}),
				...(mut.label !== undefined && { label: mut.label }),
			});
			if (!reconciled) {
				// Reachable on one real path: a conversion into a select kind
				// (options `.min(1)` required) whose mutation carries no seed
				// options from a source kind with no options of
				// its own (text → single_select). The batch-building layers
				// (the SA tool, the builder gesture) always attach the seed, so
				// hitting this is a caller bug; every other kind pair in a
				// `convertTargets` list reconciles by construction. Throwing
				// inside an Immer reducer would propagate up through
				// `store.applyMany()` and crash the surrounding render —
				// warning + no-op keeps the app alive while making the anomaly
				// visible in dev tools.
				console.warn(
					`convertField: couldn't reconcile "${field.id}" from "${field.kind}" to "${mut.toKind}", the converted shape failed the field schema, so the field was left unchanged.`,
					{ uuid: mut.uuid, field },
				);
				return;
			}
			// A group is born here, so it takes the birth rule every surface
			// that makes a group reads: one screen when its label has text and
			// none of its children is a repeat workers add entries to. A group
			// leaving for a repeat has already dropped the flag in
			// `reconcileFieldForKind`.
			if (
				reconciled.kind === "group" &&
				groupBornFieldList({
					label: reconciled.label,
					holdsUserRepeat: holdsUserRepeat(draft, mut.uuid),
				})
			) {
				reconciled.fieldList = true;
			}
			draft.fields[mut.uuid] = reconciled;
			batch?.replaced.add(mut.uuid);
			return;
		}
		case "setFieldMedia": {
			// Set or clear one message slot's media bundle. The mutation
			// carries an explicit `media: Media | null` (null survives JSON
			// where `{ key: undefined }` would not), so both set and clear
			// cross the SSE wire intact. The slot name maps to the
			// `<slot>_media` field key.
			const field = draft.fields[mut.fieldUuid];
			if (!field) return;
			const mediaKey = `${mut.slot}_media` as const;
			// Guard slot-vs-kind against the schema key set (not `key in field`
			// — an unset optional slot is absent as an own property even on a
			// supporting kind). A slot the kind doesn't declare is skipped
			// rather than written as a stray key the strict field schema would
			// later reject. The SA tool rejects this up front; the reducer
			// guard is the backstop for any other emitter.
			if (!fieldKindDeclaresKey(field.kind, mediaKey)) {
				console.warn(
					`setFieldMedia: skipped setting ${mut.slot} media on "${field.id}", a "${field.kind}" field has no ${mediaKey} slot.`,
					{ uuid: mut.fieldUuid, slot: mut.slot },
				);
				return;
			}
			// A clear removes the own property completely (the slot is
			// `.optional()`, never stored as `null` or `undefined`). Cast through
			// a record view: the two `<slot>_media` keys live on different
			// arms of the discriminated `Field` union with no single common
			// parent, so a structural write is the cleanest way to set one.
			let carrier: Record<string, unknown> = field as Record<string, unknown>;
			let key: string = mediaKey;
			if (mut.optionUuid !== undefined) {
				const source = writableInlineSource(field);
				if (!source) return;
				const index = source.options.findIndex(
					(option) => option.uuid === mut.optionUuid,
				);
				const choice = source.options[index];
				if (!choice) return;
				if (Object.isFrozen(choice)) source.options[index] = { ...choice };
				carrier = source.options[index];
				key = "media";
			}
			if (mut.sharedOnly) {
				const translations = (carrier[key] as Media | undefined)
					?.mediaByLanguage;
				if (mut.media === null && !translations) delete carrier[key];
				else
					carrier[key] = {
						...mut.media,
						...(translations && { mediaByLanguage: translations }),
					};
				return;
			}
			if (mut.languageEntry !== undefined && mut.language) {
				carrier[key] ??= {};
				if (Object.isFrozen(carrier[key]))
					carrier[key] = structuredClone(carrier[key]);
				const bundle = carrier[key] as Media;
				replaceMediaLanguageEntry(bundle, mut.language, mut.languageEntry);
				if (!Object.keys(bundle).length) delete carrier[key];
				return;
			}
			const { sourceLanguage, defaultLanguage } = effectiveAppLocalization(
				draft.localization,
			);
			const next =
				mut.language === undefined
					? mut.media
					: editMediaInLanguage(
							carrier[key] as Media | undefined,
							mut.media,
							mut.language,
							sourceLanguage,
							defaultLanguage,
						);
			if (next == null) delete carrier[key];
			else carrier[key] = next;
			return;
		}
		case "addOption":
		case "updateOption":
		case "removeOption":
		case "moveOption":
			applyOptionMutation(draft, mut);
			return;
	}
}

/** A patch can install a plain field sharing frozen parts from an
 * earlier step. Immer does not proxy nested values of assigned objects.
 * Copy only the path we write. A choice can itself still be frozen. */
function writableInlineSource(field: Draft<Field>) {
	if (!("optionsSource" in field) || field.optionsSource.kind !== "inline")
		return;
	const source = field.optionsSource;
	if (!Object.isFrozen(source) && !Object.isFrozen(source.options))
		return source;
	const writable = { ...source, options: [...source.options] };
	field.optionsSource = writable;
	return writable;
}

/**
 * Granular select-option mutations. The `options` array IS the sequence,
 * keyed by per-option `uuid` for addressing, so two
 * members editing different options merge.
 *
 * These reducers mutate the inline `field.optionsSource.options` IN PLACE and
 * DELIBERATELY do not
 * re-parse the field through `fieldSchema` (which carries `options.min(1)`):
 * a `removeOption` that takes the last option must reach the commit gate as a
 * select with no options so `SELECT_NO_OPTIONS` can reject it — a re-parse here
 * would warn-skip the reducer and the gate would see no change. `update`
 * A content `update` cannot clobber a concurrent `moveOption`: place is the
 * array position, which an update never touches.
 */
function applyOptionMutation(
	draft: Draft<BlueprintDocShape>,
	mut: Extract<
		Mutation,
		{ kind: "addOption" | "updateOption" | "removeOption" | "moveOption" }
	>,
): void {
	const field = draft.fields[mut.fieldUuid];
	const source = field && writableInlineSource(field);
	if (!source) return;
	const options = source.options;
	switch (mut.kind) {
		case "addOption": {
			// Idempotent on uuid (a re-applied add is a no-op).
			if (options.some((o) => o.uuid === mut.option.uuid)) return;
			source.options = spliceEntryAfter(
				options,
				structuredClone(mut.option),
				mut.after,
			) as typeof source.options;
			return;
		}
		case "updateOption": {
			const idx = options.findIndex((o) => o.uuid === mut.uuid);
			if (idx === -1) return;
			// Replace content in place. The option keeps its position because
			// position is the index it already occupies, so there is nothing to
			// carry across — a content edit cannot clobber a concurrent move.
			options[idx] = { ...mut.option, uuid: mut.uuid };
			return;
		}
		case "removeOption": {
			const idx = options.findIndex((o) => o.uuid === mut.uuid);
			if (idx !== -1) options.splice(idx, 1);
			return;
		}
		case "moveOption": {
			// The `options` array IS the sequence, so the move reorders it. An
			// option a peer removed cannot be moved back into it.
			const opt = options.find((o) => o.uuid === mut.uuid);
			if (opt === undefined) return;
			source.options = spliceEntryAfter(
				options,
				opt,
				mut.after,
			) as typeof source.options;
			return;
		}
	}
}
