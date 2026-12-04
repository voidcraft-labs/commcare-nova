/**
 * SA tool: `attach_option_media` — set or clear the image/audio/video on
 * one or more options of single-/multi-select fields in a single call.
 *
 * Each select option carries its own optional `media` bundle (image +
 * audio + video) so a visual-pick UI can show a picture or play audio
 * beside each choice. Every attachment in the batch locates a field,
 * finds the option by its stable UUID, and replaces that option's
 * `media` bundle; an empty bundle
 * (`{}`) clears it. A whole picture-choice field — or several fields —
 * authors in one call; one attachment is a length-1 `attachments` array.
 *
 * Only `single_select` / `multi_select` fields carry options; any other
 * kind fails with an Elm-shape error. An option UUID that isn't among the
 * field's options likewise fails.
 *
 * The batch is all-or-nothing (`commitMediaBatch`): every attachment must
 * resolve and every set slot must pass the at-source asset verdict
 * (exists / owned / ready / kind-matched / plays where the app runs)
 * before the single gated commit; any failure returns `{ error }` naming
 * every offending attachment and nothing is written. Two attachments
 * addressing the same option apply in order — the later one wins.
 *
 * Both the SA chat factory and the MCP adapter call this through the
 * shared `ToolInvocationContext`.
 */

import { z } from "zod";
import { uuidSchema } from "@/lib/domain";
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
	mediaBundleInput,
	type ResolvedMediaBatchItem,
} from "./shared";

const optionMediaAttachmentSchema = fieldAddressSchema
	.extend({
		optionUuid: uuidSchema.describe(
			"The stable UUID of the option to attach media to.",
		),
		language: appLanguageIdentitySchema
			.optional()
			.describe(
				"The app language whose files to change. Leave this out to edit the " +
					"shared files. In another language, a role left out of `media`, or " +
					"an empty `{}`, goes back to the shared file: a language can't hide " +
					"a shared file.",
			),
		media: mediaBundleInput(
			"The image/audio/video to attach to this option. Supply any subset " +
				"of `image`, `audio`, `video` as asset ids (discover them with " +
				"list_media_assets). You can also keep the existing value returned for `image`. " +
				"Pass an empty object `{}` to clear the option's " +
				"media; in another language it goes back to the shared files.",
		),
	})
	.strict();

export const attachOptionMediaInputSchema = z.strictObject({
	attachments: z
		.array(optionMediaAttachmentSchema)
		.min(1)
		.describe(
			"The option attachments to apply, each naming a select field, one " +
				"of its option values, and the media bundle for it. Batch every " +
				"attachment you're making in one call — a whole picture-choice " +
				"field's options, across fields and forms as needed. The batch " +
				"commits as a whole.",
		),
});

export type AttachOptionMediaInput = z.infer<
	typeof attachOptionMediaInputSchema
>;

export type AttachOptionMediaResult = MutationSuccess | { error: string };

export const attachOptionMediaTool = {
	description:
		"Set or clear image/audio/video on select-field options — attachments may span fields and forms. An empty media object clears the shared files, and in another language goes back to them.",
	inputSchema: attachOptionMediaInputSchema,
	async execute(
		input: AttachOptionMediaInput,
		ctx: ToolInvocationContext,
	): Promise<MutatingToolResult<AttachOptionMediaResult>> {
		const doc = ctx.snapshot.doc;
		const languages = effectiveAppLocalization(doc.localization);
		const { attachments } = input;
		try {
			// Resolve every attachment before writing anything, collecting
			// every failure — `commitMediaBatch` reports them as one
			// all-or-nothing error.
			const resolved: ResolvedMediaBatchItem[] = [];
			const failures: string[] = [];
			for (const [i, attachment] of attachments.entries()) {
				const { optionUuid, media } = attachment;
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
				if (field.kind !== "single_select" && field.kind !== "multi_select") {
					failures.push(
						`attachments[${i}]: field "${field.id}" is a ${field.kind} field, which has no options to attach media to. Option media is only for single_select and multi_select fields.`,
					);
					continue;
				}
				if (field.optionsSource.kind !== "inline") {
					failures.push(
						`attachments[${i}]: field "${field.id}" uses lookup choices, which do not have authored option UUIDs or per-option media.`,
					);
					continue;
				}

				const index = field.optionsSource.options.findIndex(
					(o) => o.uuid === optionUuid,
				);
				if (index < 0) {
					failures.push(
						`attachments[${i}]: field "${field.id}" has no option with UUID "${optionUuid}".`,
					);
					continue;
				}

				// Empty bundle clears the option's media; a populated bundle
				// sets it. An all-empty bundle resolves to `undefined` so the
				// option drops its `media` key rather than storing an empty
				// object.
				const setKinds = Object.entries(media)
					.filter(([, v]) => v !== undefined)
					.map(([k]) => k);

				resolved.push({
					mutations: [
						{
							kind: "setFieldMedia",
							fieldUuid: field.uuid,
							slot: "label",
							optionUuid,
							language,
							media: setKinds.length ? media : null,
						},
					],
					expectations: bundleExpectations(
						media,
						`option "${optionUuid}" of field "${field.id}"`,
					),
				});
			}

			const outcome = await commitMediaBatch({
				ctx,
				doc,
				stage: "media:option",
				resolved,
				failures,
				attemptPhrase: `attach media to ${attachments.length} option${attachments.length === 1 ? "" : "s"}`,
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

			return {
				kind: "mutate" as const,
				mutations: outcome.mutations,
				result: {
					ok: true,
					summary: { count: attachments.length },
				},
			};
		} catch (err) {
			return toToolErrorResult(err);
		}
	},
};
