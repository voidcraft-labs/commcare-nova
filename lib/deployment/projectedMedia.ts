import { lookupWireNaming } from "@/lib/commcare/lookup/naming";
import {
	type AssetManifest,
	wirePathFor,
} from "@/lib/commcare/multimedia/assetWirePath";
import {
	bulkUploadAssets,
	projectedBulkUploadAssets,
} from "@/lib/commcare/multimedia/hqJsonExportArchive";
import type { MediaAssetRecord } from "@/lib/db/mediaAssets";
import type { BlueprintDoc } from "@/lib/domain";
import { collectAssetRefs, walkAssetRefs } from "@/lib/domain/mediaRefs";
import type { MediaAssetId } from "@/lib/domain/multimedia";
import type { LookupTableDefinition } from "@/lib/lookup/types";
import { resolveMediaManifest } from "@/lib/media/manifest";
import type { AdoptedMediaFile } from "./adoption";
import { attachmentUrlTarget } from "./attachmentTarget";
import { projectLookupNaming } from "./projectLookupNaming";
import type { DeploymentScope, DeploymentTargetKey } from "./store";

/** Observe the same physical files the publish body can attach. A reading
 * supplies staged files before the manifest allocates any aliases. */
export async function projectedTargetMedia(input: {
	readonly doc: BlueprintDoc;
	readonly scope: DeploymentScope;
	readonly target: DeploymentTargetKey;
	readonly heldPaths: ReadonlyMap<MediaAssetId, string>;
	readonly streamBytes?: true;
	readonly incoming?: readonly AdoptedMediaFile[];
	readonly loadAssets?: (
		ids: readonly MediaAssetId[],
	) => Promise<readonly MediaAssetRecord[]>;
	readonly lookupDefinitions?: readonly LookupTableDefinition[];
}): Promise<AssetManifest | null> {
	const { doc, scope, target, heldPaths, incoming = [] } = input;
	const retained = !!doc.appSettings.retainedMediaPlacements?.length;
	const manifest = new Map(
		await resolveMediaManifest(doc, scope.projectId, {
			withBytes: false,
			streamBytes: input.streamBytes,
			loadAssets: input.loadAssets,
			...(retained && { applyRetainedPlacements: false as const }),
			heldPaths,
		}),
	);
	const staged = new Map(incoming.map((file) => [file.assetId, file]));
	if (staged.size) {
		for (const { assetId, slotKind } of walkAssetRefs(doc)) {
			const file = staged.get(assetId as MediaAssetId);
			if (!file || manifest.has(assetId)) continue;
			manifest.set(file.assetId, {
				assetId: file.assetId,
				kind: slotKind,
				mimeType: "application/octet-stream",
				wirePath:
					heldPaths.get(file.assetId) ??
					wirePathFor(file.contentHash, file.extension),
				contentHash: file.contentHash,
				extension: file.extension,
			});
		}
	}
	if (!retained) return bulkUploadAssets(doc, manifest);
	for (const id of collectAssetRefs(doc)) if (!manifest.has(id)) return null;
	const definitions =
		input.lookupDefinitions ??
		(await projectLookupNaming(scope, doc))?.definitions;
	return projectedBulkUploadAssets(doc, manifest, {
		attachmentTarget: attachmentUrlTarget(target),
		...(definitions?.length && {
			lookupNaming: lookupWireNaming(definitions),
		}),
	});
}
