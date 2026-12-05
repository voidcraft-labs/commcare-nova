// lib/media/manifest.ts
//
// Resolves a blueprint's media references into the `AssetManifest` the
// wire emitters (`expandDoc` / `compileCcz`) consume. The one bridge
// from storage (Postgres rows + GCS bytes) to the CommCare wire-path
// vocabulary — which is why this file is the single media-side member
// of the `lib/commcare` import allowlist (see biome.json).
//
// Server-only: it reads Postgres + GCS. The compile / upload routes
// and the MCP compile tool call it; the validation loop and asset-free
// previews skip it (passing no manifest = media emission off).

import "server-only";

import {
	type AssetManifest,
	type ResolvedMediaAsset,
	wirePathFor,
} from "@/lib/commcare/multimedia/assetWirePath";
import { withPlacedMediaFiles } from "@/lib/commcare/multimedia/placedFiles";
import { loadAssetsByIds, type MediaAssetRecord } from "@/lib/db/mediaAssets";
import type { BlueprintDoc, Column } from "@/lib/domain";
import type { IconRef } from "@/lib/domain/builtinIcons";
import { caseImageMapSelection } from "@/lib/domain/caseImageFiles";
import { caseMappingRowUuid } from "@/lib/domain/caseMappingRows";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import {
	activeRetainedMediaPlacements,
	type MediaSite,
} from "@/lib/domain/mediaPlacement";
import { type AssetRef, collectAssetRefs } from "@/lib/domain/mediaRefs";
import {
	ASSET_SIZE_CAPS_BYTES,
	asMediaAssetId,
	isMediaKind,
	type MediaAssetId,
	type MediaKind,
} from "@/lib/domain/multimedia";
import { downloadAssetBytes } from "@/lib/storage/media";
import { mapWithConcurrency } from "@/lib/utils/concurrency";
import {
	partitionAssetRefs,
	resolveBuiltinManifestEntries,
} from "./builtinIconAssets";
import { projectMediaByteSource } from "./exportBytes";

/**
 * Max GCS object downloads in flight at once when resolving a manifest's
 * bytes. Small on purpose — the total volume is already bounded by the
 * validator's aggregate-byte ceiling, so this only smooths the peak
 * (concurrent open streams + bytes held simultaneously), not the total.
 */
const MEDIA_DOWNLOAD_CONCURRENCY = 6;

export interface ResolveManifestOptions {
	/**
	 * Load each referenced asset's bytes from GCS. Required for the
	 * compile path (the `.ccz` bundles the files) and the HQ multimedia
	 * upload; omitted for the HQ-JSON-only path (preview / upload-JSON),
	 * which needs only the wire paths the references resolve to.
	 */
	withBytes: boolean;
	streamBytes?: boolean;
	/** A reading can add staged files before assigning physical paths. */
	applyRetainedPlacements?: false;
	/** An authorized metadata snapshot can supply the requested Project rows. */
	loadAssets?: (
		ids: readonly MediaAssetId[],
	) => Promise<readonly MediaAssetRecord[]>;
	/**
	 * The paths the export's target holds for its uploaded files, by asset:
	 * a file that came in from CommCare HQ keeps the path HQ holds it under
	 * on the project space it came from. An asset with no entry, and every
	 * built-in icon (which has no asset row and is never held), takes its
	 * content-hash path.
	 */
	heldPaths?: ReadonlyMap<MediaAssetId, string>;
}

/**
 * Build the `AssetManifest` for a blueprint: walk every media reference,
 * load the project's matching rows in one batch, keep only the `ready`
 * ones, give each asset its wire path (the path `heldPaths` names for it,
 * else its content-hash path), and (when `withBytes`) stream its bytes
 * from GCS.
 *
 * The scope is the doc's referenced ids filtered to `projectId` — a
 * reference to a foreign-PROJECT asset is filtered out (it never lands
 * in the manifest), which surfaces at emission as `MEDIA_ASSET_NOT_FOUND`.
 * That filter is the cross-tenant defense: media is shared at the Project
 * boundary, so an export resolves only the assets of its own Project.
 *
 * Returns an empty manifest when the doc references no media — the
 * emitters treat an empty manifest the same as media-off, so a
 * media-free app costs one cheap `collectAssetRefs` walk and no I/O.
 *
 * The wire-emission manifest filters out non-`ready` rows here even
 * though `loadAssetsByIds` returns them — a pending row's GCS object
 * is unvalidated bytes, so resolving a `jr://` ref to it would bundle
 * garbage into the CCZ. The validator's `mediaAssetReady` rule fires
 * first in the SA loop with the user-actionable "still uploading"
 * message; the filter here is the lower-layer guard for any caller
 * that reaches emission without the validator (`compileCcz`,
 * `expandDoc` invoked directly from tests).
 *
 * A doc reference whose asset doesn't make it into the manifest
 * (foreign-project, deleted, or filtered pending here) surfaces at
 * emission as a `requireAssetRef` throw — the floor when the
 * validator path was skipped.
 */
export async function resolveMediaManifest(
	doc: BlueprintDoc,
	projectId: string,
	options: ResolveManifestOptions,
): Promise<AssetManifest> {
	const ids = [...collectAssetRefs(doc)];
	if (ids.length === 0) return new Map();

	// Built-in icon refs (`nova-icon:<slug>`) carry no asset row — they
	// resolve from the shipped catalog + `public/nova-icons/` bytes. Route them
	// away from the asset-row load and synthesize their manifest entries; only
	// the real ids hit `loadAssetsByIds`.
	const { realIds, builtinSlugs } = partitionAssetRefs(ids);

	// Keep `ready` rows of a wire-attachable (media) kind. Carrier slots
	// hold an opaque `MediaAssetId` (the brand doesn't encode kind), so the
	// wire/library boundary is RUNTIME-enforced and fail-closed, not
	// compile-time: the validator's `mediaKindMatches` rule rejects a
	// document id in a media slot before compile, and this `isMediaKind`
	// filter is the wire-layer floor for any caller that reaches emission.
	// Keep it even though it reads as redundant — it's the last guard that
	// a document never lands in the suite. It also narrows the row into
	// `ResolvedMediaAsset` (whose `kind` is `MediaKind`).
	const rows =
		realIds.length === 0
			? []
			: (
					await (options.loadAssets?.(realIds) ??
						loadAssetsByIds(realIds, projectId))
				).filter(
					(row): row is MediaAssetRecord & { kind: MediaKind } =>
						row.status === "ready" && isMediaKind(row.kind),
				);
	// Bytes (when requested) stream from GCS. Compile is interactive (the
	// user clicked "Compile to CCZ"), so serializing the awaits in a `for`
	// loop would stretch the round-trip to sum(per-asset latency) — but
	// firing ALL downloads at once (`Promise.all`) opens one GCS read
	// stream per asset and holds every asset's bytes in memory at the same
	// peak. Bound the in-flight count instead: the aggregate-byte ceiling
	// (enforced upstream in the media validator) caps the TOTAL, and this
	// caps how much arrives at once. Order is preserved, so the manifest
	// map key order is stable.
	const entries = await mapWithConcurrency(
		rows,
		MEDIA_DOWNLOAD_CONCURRENCY,
		async (row) => {
			const bytes = options.withBytes
				? await downloadAssetBytes(
						row.gcsObjectKey,
						ASSET_SIZE_CAPS_BYTES[row.kind],
					)
				: undefined;
			const id = asMediaAssetId(row.id);
			return [
				id,
				{
					assetId: id,
					wirePath:
						options.heldPaths?.get(id) ??
						wirePathFor(row.contentHash, row.extension),
					kind: row.kind,
					mimeType: row.mimeType,
					contentHash: row.contentHash,
					extension: row.extension,
					...(bytes !== undefined && { bytes }),
					...(options.streamBytes && {
						byteSource: projectMediaByteSource(
							row.gcsObjectKey,
							row.sizeBytes,
							row.contentHash,
						),
					}),
				} satisfies ResolvedMediaAsset,
			] as const;
		},
	);
	// Built-in icons resolve to the same `ResolvedMediaAsset` shape, deduped by
	// slug, so the emitters (CCZ bundle, media_suite, itext, HQ upload) treat them
	// identically to uploads. Multiple modules referencing one slug collapse to a
	// single wire entry via the shared content-hash wire path.
	const builtinEntries = await resolveBuiltinManifestEntries(
		builtinSlugs,
		options.withBytes || options.streamBytes === true,
	);
	const manifest = new Map<IconRef, ResolvedMediaAsset>();
	for (const [id, asset] of entries) manifest.set(id, asset);
	for (const [id, asset] of builtinEntries) manifest.set(id, asset);
	return options.applyRetainedPlacements === false
		? manifest
		: withPlacedMediaFiles(doc, manifest);
}

/** A report names the carriers of the submitted physical entry. Equal bytes
 * can be installed from several paths, and a failed alias can be retried
 * without naming the carriers whose other path already succeeded. */
export function assetWirePaths(
	manifest: AssetManifest,
	doc: BlueprintDoc,
): (ref: AssetRef) => readonly string[] {
	const placements = activeRetainedMediaPlacements(doc);
	const physical = new Map<string, string>();
	for (const asset of manifest.values()) {
		if (asset.retainedSourcePath)
			physical.set(
				JSON.stringify([asset.assetId, asset.retainedSourcePath]),
				asset.wirePath,
			);
	}
	const app = effectiveAppLocalization(doc.localization);
	const codes = app.languageOrder.map((tag) => app.wireCodes[tag]);
	const columns = new Map(
		Object.values(doc.modules).flatMap((module) =>
			(module.caseListConfig?.columns ?? []).flatMap((column) =>
				column.kind === "image-map" ? [[column.uuid, column] as const] : [],
			),
		),
	);
	const held = Map.groupBy(placements.values(), ({ site, asset }) =>
		JSON.stringify([asset, ...mediaOwnerKey(site)]),
	);
	return (ref) => {
		const base = manifest.get(ref.assetId)?.wirePath;
		const key = referenceOwnerKey(ref, columns);
		const language =
			ref.location.language === undefined
				? undefined
				: ref.location.formerLanguage
					? ref.location.language
					: app.wireCodes[ref.location.language];
		const sites = !key
			? []
			: (held.get(JSON.stringify([ref.assetId, ...key])) ?? []).filter(
					({ site }) =>
						language === undefined ||
						("language" in site && site.language === language),
				);
		if (!sites.length) return base === undefined ? [] : [base];
		const location = ref.location;
		const row =
			location.kind === "image_map_mapping"
				? columns.get(location.columnUuid)?.mapping[location.rowIndex]
				: undefined;
		const chosen = row && caseImageMapSelection(row, undefined, codes);
		const carriesDefault =
			base !== undefined &&
			chosen?.file === ref.assetId &&
			!sites.some(
				({ site }) =>
					site.kind === "case-image" &&
					site.view === undefined &&
					site.language === chosen.language,
			);
		return [
			...(carriesDefault && base !== undefined ? [base] : []),
			...new Set(
				sites.flatMap(({ sourcePath }) => {
					const path = physical.get(JSON.stringify([ref.assetId, sourcePath]));
					return path === undefined ? [] : [path];
				}),
			),
		];
	};
}

function mediaOwnerKey(site: MediaSite) {
	switch (site.kind) {
		case "choice":
			return [site.kind, site.owner, site.role];
		case "question":
			return [site.kind, site.owner, site.role, site.slot];
		case "case-image":
			return [site.kind, site.owner, site.row];
		case "logo":
			return [site.kind];
		case "lookup":
			return [site.kind, site.owner];
		default:
			return [site.kind, site.owner, site.role, site.layer];
	}
}

const navigationRole = {
	module_icon: ["module", "icon"],
	module_audio_label: ["module", "audio"],
	case_list_icon: ["case-list", "icon"],
	case_list_audio_label: ["case-list", "audio"],
	case_list_registration_icon: ["register", "icon"],
	case_list_registration_audio_label: ["register", "audio"],
} as const;

function referenceOwnerKey(
	ref: AssetRef,
	columns: ReadonlyMap<string, Extract<Column, { kind: "image-map" }>>,
) {
	const { location, role } = ref;
	switch (location.kind) {
		case "app_logo":
			return ["logo"];
		case "case_list_lookup_icon":
			return ["lookup", location.moduleUuid];
		case "field_media_bundle":
			return [
				"question",
				location.fieldUuid,
				role,
				location.bundleKey === "label_media"
					? "label"
					: location.bundleKey === "help_media"
						? "help"
						: location.bundleKey,
			];
		case "option_media":
			return ["choice", location.optionUuid, role];
		case "image_map_mapping": {
			const column = columns.get(location.columnUuid);
			const row = column?.mapping[location.rowIndex];
			return (
				row && [
					"case-image",
					location.columnUuid,
					caseMappingRowUuid(location.columnUuid, row),
				]
			);
		}
		case "form_icon":
		case "form_audio_label":
			return [
				"form",
				location.formUuid,
				location.kind === "form_icon" ? "icon" : "audio",
				location.translationOverride ? "override" : "ordinary",
			];
		default: {
			const [kind, role] = navigationRole[location.kind];
			return [
				kind,
				location.moduleUuid,
				role,
				location.translationOverride ? "override" : "ordinary",
			];
		}
	}
}
