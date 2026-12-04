/**
 * Shared input schemas + helpers for the dedicated media SA tools.
 *
 * The generic field-mutation tools (`addFields` / `editField`) and the
 * case-list-config tools deliberately OMIT every media slot — the SA can
 * neither mint nor discover an asset id from those surfaces, so exposing
 * a media slot there would only let the model write a dangling reference.
 * The media tools in this package are the dedicated authoring surface:
 * the SA discovers asset ids via `list_media_assets`, then attaches them
 * to a carrier through one of the `attach*` / `set*` tools here.
 *
 * Two carrier families, two slot shapes:
 *
 *   - **Field + option carriers** (a field's label / hint / help /
 *     validation message, and select options) take a full `Media` bundle
 *     — image + audio + video, any subset, and a question's label an
 *     inline video besides. `mediaSchema` is the single source of truth
 *     for that bundle; the tools reuse it directly.
 *   - **Menu carriers** (module / form menu tiles, app logo) take only
 *     direct `MediaAssetId` slots (image + audio, or just image for the logo)
 *     — see `lib/domain/multimedia.ts::mediaSchema`'s docstring for why
 *     menu carriers don't use the bundle.
 *
 * Every attach runs the at-source asset verdict BEFORE its gated commit
 * (`attachGuardedMutate` below → `lib/media/attachVerdicts.ts`): the
 * asset must exist in the caller's library, be `ready`, match the slot's
 * kind, and play on every platform the app runs on — so a committed reference can't dangle, and the export
 * boundary's media rules become defense-in-depth (legacy refs, ops
 * disasters) rather than the gate a live attach relies on. Clears carry
 * no expectations and skip the asset read entirely.
 * (`remove_media_asset` is the deletion-side twin — it refuses to orphan
 * a live reference at the source.)
 */

import { z } from "zod";
import { loadAppProjectId } from "@/lib/db/apps";
import type { AdmittedMutationBatch } from "@/lib/doc/mutationAdmission";
import type { Mutation } from "@/lib/doc/types";
import {
	asMediaAssetId,
	type BlueprintDoc,
	type BuiltinIconRefFor,
	builtinIconRef,
	type IconSlug,
	iconCatalogEntry,
	isBuiltinIconRef,
	type Media,
	type MediaAssetId,
	mediaAssetIdSchema,
} from "@/lib/domain";
import {
	mediaValuesSchema,
	sharedMediaValuesSchema,
} from "@/lib/domain/multimedia";
import {
	type MediaAttachExpectation,
	mediaAttachVerdict,
} from "@/lib/media/attachVerdicts";
import type { ToolInvocationContext } from "../../workspace/types";
import { type GuardedMutateOutcome, guardedMutate } from "../common";

/**
 * The bundle a help text or a choice carries: image, audio and video.
 * Reuses the domain's bundle schema (`sharedMediaValuesSchema`, the stored
 * `mediaValuesSchema` without the inline video only a question's label
 * plays) so the tool boundary and the stored shape can't drift — strict,
 * optional image and uploaded-media slots, with no `.transform()`, so it
 * lowers cleanly to JSON Schema for the provider tool-input compiler.
 *
 * Clearing a slot is "omit it from the bundle" — an absent key resolves
 * to `undefined` and the carrier drops the reference. Passing an empty
 * bundle (`{}`) clears every slot.
 */
export const mediaBundleInput = (description: string) =>
	sharedMediaValuesSchema.describe(description);

/**
 * The bundle a field's message slots carry: `mediaBundleInput`'s roles and
 * the inline video, which a tool refuses on a help text (only a question's
 * label plays one).
 */
export const fieldMediaBundleInput = (description: string) =>
	mediaValuesSchema.describe(description);

/**
 * A single uploaded-asset slot for menu audio labels and the app logo.
 * `mediaAssetIdSchema` admits only Nova's canonical lowercase UUID spelling
 * and lowers to the same regex-constrained JSON Schema for SA/MCP callers.
 *
 * The SA passes `null` to clear the slot and a non-null asset id to set
 * it — a required-and-nullable shape that removes the "absent vs null"
 * ambiguity (the SA always states intent explicitly). Tool bodies map
 * `null → null` straight through to the mutation builders, which clear.
 */
export const nullableAssetSlot = (description: string) =>
	mediaAssetIdSchema.nullable().describe(description);

/**
 * The icon slot for a menu carrier (module / form tile). Unlike a plain
 * `nullableAssetSlot`, it accepts EITHER a built-in icon slug (the listed
 * enum — the common path, no upload needed) OR an uploaded image's asset id
 * (any other string), OR `null` to clear. Built-in icons are the library Nova
 * ships; the SA picks one by name, no `list_media_assets` round-trip. The
 * `anyOf` carries the slug list so the model sees the choices while still
 * allowing an asset-id string. `resolveIconInput` disambiguates at runtime.
 */
export const nullableIconSlot = <
	const Slugs extends readonly [string, ...string[]],
>(
	slugs: Slugs,
	description: string,
) =>
	z
		.union([z.enum(slugs), mediaAssetIdSchema])
		.nullable()
		.describe(description);

/**
 * The two field-message slots a `Media` bundle can attach to: the ones a
 * CommCare runtime draws media for. Mirrors the `*_media` keys on the
 * field schema bases (`label_media` / `help_media`) — the SA names the
 * slot by its message role (`label` / `help`), and the tool maps it to the
 * `<slot>_media` key. A hint, a validation message and a group's or
 * repeat's label carry text alone (`lib/domain/fields/base.ts`). `required`
 * is deliberately absent: CommCare's runtime parses no `jr:requiredMsg`, so
 * there is no `required_msg_media` slot to target.
 */
export const FIELD_MEDIA_SLOTS = ["label", "help"] as const;
export type FieldMediaSlot = (typeof FIELD_MEDIA_SLOTS)[number];

/** The `<slot>_media` field key a `FieldMediaSlot` maps to. */
export type FieldMediaKey = `${FieldMediaSlot}_media`;

/** Map a slot name to its `<slot>_media` field key. */
export function mediaKeyForSlot(slot: FieldMediaSlot): FieldMediaKey {
	return `${slot}_media`;
}

/**
 * The expectations a `Media` bundle's SET slots impose — one per
 * populated kind, each naming the carrier (`carrierPhrase`, e.g.
 * `the label media on field "x"`) so a rejection points at the exact
 * slot. An empty bundle (a clear) imposes none.
 */
export function bundleExpectations(
	media: Media,
	carrierPhrase: string,
): MediaAttachExpectation[] {
	const out: MediaAttachExpectation[] = [];
	if (media.image !== undefined && !isBuiltinIconRef(media.image)) {
		out.push({
			assetId: media.image,
			kind: "image",
			slot: `the image on ${carrierPhrase}`,
		});
	}
	if (media.audio !== undefined) {
		out.push({
			assetId: media.audio,
			kind: "audio",
			slot: `the audio on ${carrierPhrase}`,
		});
	}
	if (media.video !== undefined) {
		out.push({
			assetId: media.video,
			kind: "video",
			slot: `the video on ${carrierPhrase}`,
		});
	}
	if (media.videoInline !== undefined) {
		out.push({
			assetId: media.videoInline,
			kind: "video",
			slot: `the inline video on ${carrierPhrase}`,
		});
	}
	return out;
}

/**
 * The expectation a single nullable asset slot imposes — present iff the
 * call SETS the slot (a `null` clear imposes none). `slotPhrase` names
 * the carrier slot itself (`the icon on module "x"`).
 */
export function slotExpectation(
	value: MediaAssetId | null,
	kind: MediaAttachExpectation["kind"],
	slotPhrase: string,
): MediaAttachExpectation[] {
	return value === null ? [] : [{ assetId: value, kind, slot: slotPhrase }];
}

/**
 * Resolve a menu-tile icon input into the exact built-in ref or uploaded-media
 * UUID the matching mutation stores, plus the attach expectation it imposes:
 *
 *   - a value matching a built-in icon slug → the reserved `nova-icon:<slug>`
 *     ref and NO expectation. Built-ins have no library row — they're always a
 *     ready image, resolved from the shipped set at emit — so the at-source
 *     verdict (which reads the asset row) must not run for them. An empty
 *     expectation list is exactly what skips it.
 *   - any other non-null value is already a schema-validated uploaded UUID,
 *     with the
 *     standard image expectation so the verdict checks it exists / is ready.
 *   - `null` → clear, no expectation.
 *
 * Slugs and uploaded asset-id UUIDs can't collide, so catalog membership is a
 * sound discriminator.
 */
export function resolveIconInput<Slug extends IconSlug>(
	value: Slug | MediaAssetId | null,
	slotPhrase: string,
): {
	icon: MediaAssetId | BuiltinIconRefFor<Slug> | null;
	expectations: MediaAttachExpectation[];
} {
	if (value === null) return { icon: null, expectations: [] };
	if (iconCatalogEntry(value)) {
		return { icon: builtinIconRef(value as Slug), expectations: [] };
	}
	const assetId = asMediaAssetId(value);
	return {
		icon: assetId,
		expectations: [
			{
				assetId,
				kind: "image",
				slot: slotPhrase,
			},
		],
	};
}

/** What a media check says when the app it reads has gone. */
export const MEDIA_APP_UNAVAILABLE_MESSAGE =
	"This app is no longer available. Reload and try again.";

/**
 * The Project a media verdict scopes to (media's tenant), so an asset must
 * belong to THIS app's Project: resolved from the app the tool operates on,
 * or `undefined` when that app is gone. A genesis change set has no app row
 * yet, so its invocation scope IS the tenant: the same Project the change
 * set's commit re-proves under the canonical media locks.
 */
export async function mediaProjectId(
	ctx: ToolInvocationContext,
): Promise<string | undefined> {
	if (ctx.appId === null) return ctx.projectId;
	const lookup = await loadAppProjectId(ctx.appId);
	return lookup.kind === "not-found" ? undefined : lookup.projectId;
}

/**
 * Resolve the Project an SA media tool operates in — the app's Project (media's
 * tenant). A missing app is an internal inconsistency at this already-admitted
 * tool boundary. The read tools (`listMediaAssets` /
 * `removeMediaAsset`) let it propagate to the tool runner; `attachGuardedMutate`
 * resolves inline because it reports the failure in its `{ ok: false }`
 * contract rather than throwing.
 */
export async function requireToolProjectId(appId: string): Promise<string> {
	const lookup = await loadAppProjectId(appId);
	if (lookup.kind === "not-found") {
		throw new Error(
			`Couldn't find app "${appId}" while resolving its Project.`,
		);
	}
	return lookup.projectId;
}

/**
 * One resolved item of a batch media tool: the mutations it emits, the
 * verdict expectations its set slots impose. Tools that need extra per-item facts for their
 * summary (e.g. `attachFieldMedia`'s distinct-field count) intersect this
 * with their own field.
 */
export interface ResolvedMediaBatchItem {
	mutations: Mutation[];
	expectations: MediaAttachExpectation[];
}

/** Outcome of {@link commitMediaBatch}: the flattened mutation batch, or the
 *  error string for the tool's `{ error }` envelope. */
export type MediaBatchOutcome =
	| { ok: true; mutations: AdmittedMutationBatch }
	| { ok: false; error: string };

/**
 * The shared tail of every batch media tool. The batch is all-or-nothing:
 * unresolved items are reported as ONE error naming them all (so the SA
 * repairs the whole call at once instead of discovering them one by one);
 * a clean batch flattens its mutations + expectations into a single
 * verdict-guarded, gated commit.
 *
 * `attemptPhrase` names what the call tried ("set menu media on 3 tiles");
 * `itemNoun` is the entry noun the failure count uses ("item",
 * "attachment"); `outcomeVerb` completes "nothing was <verb>" ("set",
 * "attached").
 */
export async function commitMediaBatch(args: {
	ctx: ToolInvocationContext;
	doc: BlueprintDoc;
	stage: string;
	resolved: readonly ResolvedMediaBatchItem[];
	failures: readonly string[];
	attemptPhrase: string;
	itemNoun: string;
	outcomeVerb: string;
}): Promise<MediaBatchOutcome> {
	const { ctx, doc, stage, resolved, failures } = args;
	if (failures.length > 0) {
		const count =
			failures.length === 1
				? `one ${args.itemNoun}`
				: `${failures.length} ${args.itemNoun}s`;
		return {
			ok: false,
			error: `Tried to ${args.attemptPhrase}, but the batch commits as a whole and ${count} didn't resolve — nothing was ${args.outcomeVerb}:\n${failures.join("\n")}`,
		};
	}
	const mutations = resolved.flatMap((r) => r.mutations);
	const commit = await attachGuardedMutate(
		ctx,
		doc,
		mutations,
		stage,
		resolved.flatMap((r) => r.expectations),
	);
	if (!commit.ok) return { ok: false, error: commit.error };
	return { ok: true, mutations: commit.mutations };
}

/**
 * The one commit path for the attach tools: run the at-source asset
 * verdict over `expectations` (exists / owned / ready / kind-matched /
 * plays where the app runs — `lib/media/attachVerdicts.ts`), then the
 * standard validity-gated commit. The expectations ride through to
 * the workspace host so the MCP surface re-verifies them inside its
 * transactional save. A verdict failure returns the same `{ ok: false }`
 * shape as a gate rejection — the tool surfaces it in its `{ error }`
 * envelope and nothing is written.
 *
 * Clears pass an empty `expectations` and skip the asset read entirely.
 */
export async function attachGuardedMutate(
	ctx: ToolInvocationContext,
	doc: BlueprintDoc,
	mutations: Mutation[],
	stage: string,
	expectations: readonly MediaAttachExpectation[],
): Promise<GuardedMutateOutcome> {
	if (expectations.length > 0) {
		const projectId = await mediaProjectId(ctx);
		if (projectId === undefined) {
			return { ok: false, error: MEDIA_APP_UNAVAILABLE_MESSAGE };
		}
		const verdict = await mediaAttachVerdict({
			projectId,
			doc,
			expectations,
		});
		if (!verdict.ok) return { ok: false, error: verdict.error };
	}
	return guardedMutate(ctx, mutations, stage);
}
