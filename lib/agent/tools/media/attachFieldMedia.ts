/**
 * SA tool: `attach_field_media` — set or clear the image/audio/video on
 * one or more field message slots (label / help) in a single call.
 *
 * Each media-carrying message slot on a field holds its own `<slot>_media`
 * bundle (`label_media` / `help_media`). Every attachment in the batch names a field and
 * a slot; the supplied `Media` bundle replaces that slot wholesale, and
 * an empty bundle (`{}`) clears every reference on it. One attachment is
 * a length-1 `attachments` array — there is no singular twin.
 *
 * Slot availability is per-kind, not universal: `label_media` is on every
 * visible field but a group or repeat; `help_media` is on input kinds.
 * Each attachment gates its slot against the field's KIND via
 * `fieldKindDeclaresKey` — the schema key set, NOT `key in field`, because
 * an unset optional slot is absent as an own property even on a kind that
 * supports it — and an unsupported slot fails with an Elm-shape error.
 *
 * Each attachment emits the dedicated `setFieldMedia` mutation (via
 * `setFieldMediaMutations`), NOT an `updateField` patch. A clear must
 * cross the SSE wire as an explicit `null`: an `updateField` patch encodes
 * a clear as `{ <slot>_media: undefined }`, which `JSON.stringify` DROPS,
 * so the client's `applyMany` would never clear the slot and the stale
 * asset ref would persist (and auto-save back over the SA's correct
 * clear). `setFieldMedia` carries `media: Media | null` and the reducer
 * maps `null → undefined`, so both set and clear survive the wire.
 *
 * The batch is all-or-nothing (`commitMediaBatch`): every attachment must
 * resolve (field exists, slot supported) and every set slot must pass the
 * at-source asset verdict (exists / owned / ready / kind-matched / plays
 * where the app runs) before the single gated commit; any failure returns
 * `{ error }` naming every offending attachment and nothing is written.
 * Two attachments addressing the same (field, slot) apply in order — the
 * later one wins.
 *
 * Both the SA chat factory and the MCP adapter call this through the
 * shared `ToolInvocationContext`.
 */

import { z } from "zod";
import type { Field, Uuid } from "@/lib/domain";
import { fieldKindDeclaresKey } from "@/lib/domain";
import {
	appLanguageIdentitySchema,
	effectiveAppLocalization,
	languageTag,
} from "@/lib/domain/localization";
import type { ToolInvocationContext } from "../../workspace/types";
import { type MutatingToolResult, toToolErrorResult } from "../common";
import {
	fieldAddressSchema,
	resolveFieldAddress,
} from "../shared/entityAddresses";
import type { MutationSuccess } from "../shared/toolCallSummary";
import {
	bundleExpectations,
	commitMediaBatch,
	FIELD_MEDIA_SLOTS,
	type FieldMediaSlot,
	fieldMediaBundleInput,
	mediaKeyForSlot,
	type ResolvedMediaBatchItem,
} from "./shared";

const fieldMediaAttachmentSchema = fieldAddressSchema
	.extend({
		slot: z
			.enum(FIELD_MEDIA_SLOTS)
			.describe(
				"Which message slot the media attaches to: `label` (every visible " +
					"field but a group or repeat) or `help` (input fields). The media " +
					"shows alongside that message's text.",
			),
		language: appLanguageIdentitySchema
			.optional()
			.describe(
				"The app language whose files to change. Leave this out to edit the " +
					"shared files. In another language, a role left out of `media`, or " +
					"an empty `{}`, goes back to the shared file: a language can't hide " +
					"a shared file.",
			),
		media: fieldMediaBundleInput(
			"The image/audio/video to attach. Supply any subset of `image`, " +
				"`audio`, `video` as asset ids (discover them with list_media_assets). " +
				"You can also keep the existing value returned for `image`. Use " +
				"and on a `label` a `videoInline`: a video Android plays inside the " +
				"question in place of its image (Web Apps shows none). " +
				"Pass an empty object `{}` to clear every reference on this slot; " +
				"in another language it goes back to the shared files.",
		),
	})
	.strict();

export const attachFieldMediaInputSchema = z.strictObject({
	attachments: z
		.array(fieldMediaAttachmentSchema)
		.min(1)
		.describe(
			"The field-slot attachments to apply, each naming a field, one of " +
				"its message slots, and the media bundle for it. Batch every " +
				"attachment you're making in one call — the fields can span " +
				"different forms and modules. The batch commits as a whole.",
		),
});

export type AttachFieldMediaInput = z.infer<typeof attachFieldMediaInputSchema>;

export type AttachFieldMediaResult = MutationSuccess | { error: string };

export const attachFieldMediaTool = {
	description:
		"Set or clear image/audio/video on a field's label or help, and an inline video on a label. Fields may span forms. Asset ids come from list_media_assets; an empty media object clears the shared files, and in another language goes back to them. The slot must exist on the field's kind.",
	inputSchema: attachFieldMediaInputSchema,
	async execute(
		input: AttachFieldMediaInput,
		ctx: ToolInvocationContext,
	): Promise<MutatingToolResult<AttachFieldMediaResult>> {
		const doc = ctx.snapshot.doc;
		const languages = effectiveAppLocalization(doc.localization);
		const { attachments } = input;
		try {
			// Resolve every attachment before writing anything, collecting
			// every failure — `commitMediaBatch` reports them as one
			// all-or-nothing error. `fieldUuid` rides along for the
			// distinct-field summary count.
			const resolved: (ResolvedMediaBatchItem & { fieldUuid: Uuid })[] = [];
			const failures: string[] = [];
			for (const [i, attachment] of attachments.entries()) {
				const { slot, media } = attachment;
				const found = resolveFieldAddress(doc, attachment);
				if (!found.ok) {
					failures.push(
						`attachments[${i}]: ${found.error}. Run getForm or searchBlueprint to find the right field.`,
					);
					continue;
				}

				const { field } = found;
				const language = attachment.language
					? languageTag(attachment.language)
					: languages.sourceLanguage;
				if (!languages.languageOrder.includes(language)) {
					failures.push(
						`attachments[${i}]: This language is not in the app. Choose one of the app’s languages or add it first.`,
					);
					continue;
				}
				const mediaKey = mediaKeyForSlot(slot);
				// Slot availability is per-KIND, asked of the schema — not of
				// this field instance. An unset optional `<slot>_media` is absent
				// as an own property even on a kind that supports it, so
				// `key in field` would falsely reject a field that simply has no
				// media yet. `fieldKindDeclaresKey` reads the kind's schema key
				// set, the same source of truth the reducer's
				// `pickFieldKeysForKind` filter uses — so a slot the kind doesn't
				// carry is rejected here rather than silently dropped downstream.
				if (!fieldKindDeclaresKey(field.kind, mediaKey)) {
					failures.push(
						`attachments[${i}]: field "${field.id}" is a ${field.kind} field, whose ${slot} carries no media, so there's no ${slot} slot to attach to. ${supportedSlotsHint(field.kind)}`,
					);
					continue;
				}

				if (slot !== "label" && media.videoInline !== undefined) {
					failures.push(
						`attachments[${i}]: Only a question's label plays an inline video, and this attachment puts one on the ${slot} of field "${field.id}". You can attach it to the label instead, or as the help's \`video\`.`,
					);
					continue;
				}

				// Empty bundle clears the slot; a populated bundle sets it. An
				// all-empty bundle becomes a `null` payload so the reducer drops
				// the slot (rather than storing an empty object). `null` survives
				// JSON over the SSE wire; `undefined` would not.
				const setKinds = Object.entries(media)
					.filter(([, v]) => v !== undefined)
					.map(([k]) => k);
				resolved.push({
					mutations: [
						{
							kind: "setFieldMedia",
							fieldUuid: field.uuid,
							slot,
							language,
							media: setKinds.length ? media : null,
						},
					],
					expectations: bundleExpectations(
						media,
						`the ${slot} media on field "${field.id}"`,
					),
					fieldUuid: field.uuid,
				});
			}

			const outcome = await commitMediaBatch({
				ctx,
				doc,
				stage: "media:field",
				resolved,
				failures,
				attemptPhrase: `attach media to ${attachments.length} field slot${attachments.length === 1 ? "" : "s"}`,
				itemNoun: "attachment",
				outcomeVerb: "attached",
			});
			if (!outcome.ok) {
				return {
					kind: "mutate" as const,
					mutations: [],
					result: { error: outcome.error },
				};
			}

			const fieldCount = new Set(resolved.map((r) => r.fieldUuid)).size;
			return {
				kind: "mutate" as const,
				mutations: outcome.mutations,
				result: {
					ok: true,
					summary: { count: fieldCount },
				},
			};
		} catch (err) {
			return toToolErrorResult(err);
		}
	},
};

/**
 * Build the "try one of these instead" hint listing the message slots the
 * field's KIND declares — derived from the kind's schema key set so the
 * hint can't drift from the schema (and so an unset optional slot still
 * counts as supported). An empty set (e.g. a hidden field, which carries
 * no message media) reads honestly as "carries no message media".
 */
function supportedSlotsHint(kind: Field["kind"]): string {
	const present = FIELD_MEDIA_SLOTS.filter((s: FieldMediaSlot) =>
		fieldKindDeclaresKey(kind, mediaKeyForSlot(s)),
	);
	if (present.length === 0) {
		return "This field kind carries no message media — there's no slot to attach to.";
	}
	return `This field's media slots are: ${present.join(", ")}.`;
}
