/**
 * SA tool: `set_menu_media` — set or clear menu media on one or more of four
 * carriers in a single call: a module's home-screen tile, a form's menu
 * tile, a module's case list item in its menu (`Module.caseListMenuItem`)
 * and the Register button of a case list that always offers another menu's
 * registration form (`Module.caseListRegistrationForm`, the `always` arm).
 * Each item sets its carrier's `icon` (image) and `audioLabel` (audio
 * prompt).
 *
 * Menu carriers take image + audio only (no video — see
 * `lib/domain/multimedia.ts::mediaSchema`'s docstring). One list-taking
 * tool covers every carrier — there is no per-carrier twin (the
 * no-singular-twin rule: one tile is a length-1 `items` array). An app's
 * whole menu sets in ONE call, which is also what lets the model see sibling
 * tiles side by side when it picks icons (the prompt's vary-within-a-screen
 * guidance leans on this). Each item is discriminated by `target`: the
 * module and case list item arms offer the topic-icon slugs, the form and
 * Register button arms the action-icon slugs.
 *
 * Set either slot with a file reference. An omitted slot keeps its existing
 * file or address. Null clears the shared file or restores it for a language.
 *
 * The batch is all-or-nothing (`commitMediaBatch`): every item must
 * resolve (module / form exists) and every set slot must pass the
 * at-source asset verdict (exists / owned / ready / kind-matched / plays
 * where the app runs) before the single gated commit; any failure returns
 * `{ error }` naming every offending item and nothing is written. Two
 * items addressing the same tile apply in order — the later one wins.
 *
 * Both the SA chat factory and the MCP adapter call this through the
 * shared `ToolInvocationContext`.
 */

import { z } from "zod";
import {
	alwaysOfferedRegistrationOf,
	FORM_ICON_SLUGS,
	type MediaAssetId,
	MODULE_ICON_SLUGS,
} from "@/lib/domain";
import type { IconSlug } from "@/lib/domain/builtinIcons";
import {
	appLanguageIdentitySchema,
	effectiveAppLocalization,
	languageTag,
} from "@/lib/domain/localization";

import { navigationDefaultFileEditSchema } from "@/lib/domain/navigationMedia";

import type { ToolInvocationContext } from "../../workspace/types";
import { type MutatingToolResult, toToolErrorResult } from "../common";
import {
	formAddressSchema,
	moduleAddressSchema,
	resolveFormAddress,
	resolveModuleAddress,
} from "../shared/entityAddresses";
import type { MutationSuccess } from "../shared/toolCallSummary";
import {
	commitMediaBatch,
	nullableAssetSlot,
	nullableIconSlot,
	type ResolvedMediaBatchItem,
	resolveIconInput,
	slotExpectation,
} from "./shared";

const moduleMenuItemSchema = moduleAddressSchema
	.extend({
		language: appLanguageIdentitySchema
			.optional()
			.describe(
				"The app language for these files. Omit for the shared files. In another language null restores the shared file.",
			),
		target: z.literal("module").describe("A module's home-screen tile"),
		useDefaultFile: navigationDefaultFileEditSchema
			.optional()
			.describe(
				"Choose whether each ordinary file uses the app’s default language for every language. Omitted roles keep their current setting.",
			),
		icon: nullableIconSlot(
			MODULE_ICON_SLUGS,
			"The image on the module's home-screen tile. Pass a built-in icon slug " +
				"(one of the listed topic icons, e.g. household, patient, lab) for a " +
				"ready-made icon with no upload, OR the asset id of an uploaded image " +
				"from list_media_assets, OR null to clear it.",
		).optional(),
		audioLabel: nullableAssetSlot(
			"Asset id of the audio prompt played for the module's menu label, or " +
				"null to clear it. Discover audio asset ids with list_media_assets.",
		).optional(),
	})
	.strict();

const formMenuItemSchema = formAddressSchema
	.extend({
		language: appLanguageIdentitySchema
			.optional()
			.describe(
				"The app language for these files. Omit for the shared files. In another language null restores the shared file.",
			),
		target: z.literal("form").describe("A form's menu tile"),
		useDefaultFile: navigationDefaultFileEditSchema
			.optional()
			.describe(
				"Choose whether each ordinary file uses the app’s default language for every language. Omitted roles keep their current setting.",
			),
		icon: nullableIconSlot(
			FORM_ICON_SLUGS,
			"The image on the form's menu tile. Pass a built-in icon slug (one of " +
				"the listed action icons, e.g. register, follow_up, refer) for a " +
				"ready-made icon with no upload, OR the asset id of an uploaded image " +
				"from list_media_assets, OR null to clear it.",
		).optional(),
		audioLabel: nullableAssetSlot(
			"Asset id of the audio prompt played for the form's menu label, or null " +
				"to clear it. Discover audio asset ids with list_media_assets.",
		).optional(),
	})
	.strict();

const caseListRegistrationItemSchema = moduleAddressSchema
	.extend({
		language: appLanguageIdentitySchema
			.optional()
			.describe(
				"The app language for these files. Omit for the shared files. In another language null restores the shared file.",
			),
		target: z
			.literal("case-list-registration")
			.describe("The Register button on a module's case list"),
		useDefaultFile: navigationDefaultFileEditSchema
			.optional()
			.describe(
				"Choose whether each ordinary file uses the app’s default language for every language. Omitted roles keep their current setting.",
			),
		icon: nullableIconSlot(
			FORM_ICON_SLUGS,
			"The image on the Register button. Pass a built-in icon slug (one of the listed action icons, " +
				"e.g. register), OR the asset id of an uploaded image from list_media_assets, OR null to clear " +
				"it. Web Apps shows the button's text only.",
		).optional(),
		audioLabel: nullableAssetSlot(
			"Asset id of the audio prompt played for the Register button's label, or null to clear it.",
		).optional(),
	})
	.strict();

const caseListMenuItemItemSchema = moduleAddressSchema
	.extend({
		language: appLanguageIdentitySchema
			.optional()
			.describe(
				"The app language for these files. Omit for the shared files. In another language null restores the shared file.",
			),
		target: z
			.literal("case-list-menu-item")
			.describe("A module's case list item in its menu"),
		useDefaultFile: navigationDefaultFileEditSchema
			.optional()
			.describe(
				"Choose whether each ordinary file uses the app’s default language for every language. Omitted roles keep their current setting.",
			),
		icon: nullableIconSlot(
			MODULE_ICON_SLUGS,
			"The image on the case list item. Pass a built-in icon slug (one of the listed topic icons, " +
				"e.g. household), OR the asset id of an uploaded image from list_media_assets, OR null to " +
				"clear it.",
		).optional(),
		audioLabel: nullableAssetSlot(
			"Asset id of the audio prompt played for the case list item's label, or null to clear it.",
		).optional(),
	})
	.strict();

export const setMenuMediaInputSchema = z.strictObject({
	items: z
		.array(
			z.discriminatedUnion("target", [
				moduleMenuItemSchema,
				formMenuItemSchema,
				caseListMenuItemItemSchema,
				caseListRegistrationItemSchema,
			]),
		)
		.min(1)
		.describe(
			"The tiles, items and buttons to set: module tiles (target: module), form tiles (target: form), a case list's menu item (target: case-list-menu-item) and a case list's Register button (target: case-list-registration), mixed freely.",
		),
});

export type SetMenuMediaInput = z.infer<typeof setMenuMediaInputSchema>;

export type SetMenuMediaResult = MutationSuccess | { error: string };

function menuSlotChanges<Slug extends IconSlug>(
	input: {
		icon?: Slug | MediaAssetId | null;
		audioLabel?: MediaAssetId | null;
		useDefaultFile?: z.infer<typeof navigationDefaultFileEditSchema>;
	},
	carrier: string,
) {
	const icon = resolveIconInput(input.icon ?? null, `the icon on ${carrier}`);
	return {
		files: {
			...(input.useDefaultFile && { useDefaultFile: input.useDefaultFile }),
			...(input.icon !== undefined && { icon: icon.icon }),
			...(input.audioLabel !== undefined && { audioLabel: input.audioLabel }),
		},
		expectations: [
			...icon.expectations,
			...slotExpectation(
				input.audioLabel ?? null,
				"audio",
				`the audio label on ${carrier}`,
			),
		],
	};
}

export const setMenuMediaTool = {
	description:
		"Set or clear icons and audio labels on module and form menu tiles, on a case list's menu item and on a case list's Register button. Each item can change either slot. Omit a slot to keep its file or address. Null clears the shared file or restores it for the selected language. Use useDefaultFile to choose whether an ordinary icon or recording uses the default language’s file in every language. Style the whole menu in one call so the icons read coherently together.",
	inputSchema: setMenuMediaInputSchema,
	async execute(
		input: SetMenuMediaInput,
		ctx: ToolInvocationContext,
	): Promise<MutatingToolResult<SetMenuMediaResult>> {
		const doc = ctx.snapshot.doc;
		const { items } = input;
		const languages = effectiveAppLocalization(doc.localization);
		try {
			// Resolve every item before writing anything, collecting every
			// failure — `commitMediaBatch` reports them as one all-or-nothing
			// error. The arms differ in target resolution, the mutation
			// builder, and the carrier phrase.
			const resolved: ResolvedMediaBatchItem[] = [];
			const failures: string[] = [];
			for (const [i, item] of items.entries()) {
				const language = item.language
					? languageTag(item.language)
					: languages.sourceLanguage;
				if (!languages.languageOrder.includes(language)) {
					failures.push(`items[${i}]: Choose a language the app includes.`);
					continue;
				}
				if (item.target === "module") {
					const address = resolveModuleAddress(doc, item);
					if (!address.ok) {
						failures.push(`items[${i}]: ${address.error}`);
						continue;
					}
					const mod = address.module;
					const carrierPhrase = `module "${mod.name}"`;
					const media = menuSlotChanges(item, carrierPhrase);
					resolved.push({
						mutations: [
							{
								kind: "setModuleMedia",
								uuid: mod.uuid,
								...media.files,
								language,
							},
						],
						expectations: media.expectations,
					});
				} else if (item.target === "case-list-menu-item") {
					const address = resolveModuleAddress(doc, item);
					if (!address.ok) {
						failures.push(`items[${i}]: ${address.error}`);
						continue;
					}
					const mod = address.module;
					const stored = mod.caseListMenuItem;
					if (stored === undefined) {
						failures.push(
							`items[${i}]: Module "${mod.name}" has no case list item in its menu, so there is no item to set media on. You can add one with case_list_menu_item on update_module.`,
						);
						continue;
					}
					const carrierPhrase = `the case list item of module "${mod.name}"`;
					const media = menuSlotChanges(item, carrierPhrase);
					resolved.push({
						mutations: [
							{
								kind: "setModuleMedia",
								uuid: mod.uuid,
								caseListItem: true,
								...media.files,
								language,
							},
						],
						expectations: media.expectations,
					});
				} else if (item.target === "case-list-registration") {
					const address = resolveModuleAddress(doc, item);
					if (!address.ok) {
						failures.push(`items[${i}]: ${address.error}`);
						continue;
					}
					const mod = address.module;
					const stored = alwaysOfferedRegistrationOf(doc, mod.uuid);
					if (stored === undefined) {
						failures.push(
							`items[${i}]: Module "${mod.name}" offers no registration form on its case list, so there is no Register button to set media on. You can offer one with register_from_case_list on update_module.`,
						);
						continue;
					}
					const carrierPhrase = `the Register button on ${mod.name}'s case list`;
					const media = menuSlotChanges(item, carrierPhrase);
					resolved.push({
						mutations: [
							{
								kind: "setFormMedia",
								uuid: stored.formUuid,
								registrationOf: mod.uuid,
								...media.files,
								language,
							},
						],
						expectations: media.expectations,
					});
				} else {
					const address = resolveFormAddress(doc, item);
					if (!address.ok) {
						failures.push(`items[${i}]: ${address.error}`);
						continue;
					}
					const form = address.form;
					const carrierPhrase = `form "${form.name}"`;
					const media = menuSlotChanges(item, carrierPhrase);
					resolved.push({
						mutations: [
							{
								kind: "setFormMedia",
								uuid: form.uuid,
								...media.files,
								language,
							},
						],
						expectations: media.expectations,
					});
				}
			}

			// Each item emits its carrier's mutation so that a clear survives
			// the SSE wire and the persisted row. A tile emits its dedicated
			// kind (`setModuleMedia` / `setFormMedia`), whose clear is an
			// explicit `null` (an `update*` patch would encode it as
			// `{ icon: undefined }`, which `JSON.stringify` drops). A case
			// list item emits `setCaseListMenuItem` with the entry whole, and
			// a Register button the `updateModule` of
			// `alwaysOfferedRegistrationMutations` with the slot whole, so a
			// cleared slot is an absent key of a whole value.
			const outcome = await commitMediaBatch({
				ctx,
				doc,
				stage: "media:menu",
				resolved,
				failures,
				attemptPhrase: `set menu media on ${countPhrase(items.length)}`,
				itemNoun: "item",
				outcomeVerb: "set",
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
					summary: { count: items.length },
				},
			};
		} catch (err) {
			return toToolErrorResult(err);
		}
	},
};

/** "1 tile" / "4 tiles". */
function countPhrase(n: number): string {
	return `${n} ${n === 1 ? "tile" : "tiles"}`;
}
