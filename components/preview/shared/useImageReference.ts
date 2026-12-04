// components/preview/shared/useImageReference.ts
//
// The `jr://file/` path a device holds for each image the list's image-map
// columns show, which a device's list filter reads in place of the image
// (`lib/preview/engine/caseListFilterFields.ts`). The path names the file by
// its content hash and extension, so it comes from the image's media row,
// read through the session's shared registry; an image whose row Preview has
// not read yet has no path, and its field holds no text until it arrives.

"use client";
import { useMemo } from "react";
import { useReferencedAssetRows } from "@/components/builder/media/useReferencedAssetRows";
import type { BlueprintDoc, Column } from "@/lib/domain";
import { isBuiltinIconRef } from "@/lib/domain/builtinIcons";
import { caseImageMapAssets } from "@/lib/domain/caseImageFiles";
import { collectAssetRefs } from "@/lib/domain/mediaRefs";
import {
	type ImageReference,
	installedImageReferences,
	mediaImageReference,
} from "@/lib/preview/engine/caseListFilterFields";

export function useImageReference(
	doc: BlueprintDoc,
	columns: readonly Column[],
): ImageReference {
	const assetIds = [
		...new Set(
			columns.flatMap((column) =>
				column.kind === "image-map"
					? column.mapping.flatMap(caseImageMapAssets)
					: [],
			),
		),
	];
	const hasRetainedPaths =
		assetIds.length > 0 && !!doc.appSettings.retainedMediaPlacements?.length;
	const exactPaths = hasRetainedPaths || assetIds.some(isBuiltinIconRef);
	const requested = hasRetainedPaths ? [...collectAssetRefs(doc)] : assetIds;
	const rows = useReferencedAssetRows(requested);
	const paths = assetIds.map((id) => {
		const row = rows[id];
		return [id, row ? mediaImageReference(row) : undefined] as const;
	});
	/* The registry hands back a fresh record on every render; the paths
	 * themselves change only when a row arrives, so the reference keys on them. */
	const key = paths.map(([id, path]) => `${id}=${path ?? ""}`).join("|");
	// biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the paths it joins
	const ordinary = useMemo(() => {
		const byId = new Map(paths);
		return (assetId: (typeof assetIds)[number]) => byId.get(assetId);
	}, [key]);
	const physicalKey = exactPaths
		? JSON.stringify(
				requested.map((id) => [id, rows[id] === undefined, rows[id]]),
			)
		: "";
	// biome-ignore lint/correctness/useExhaustiveDependencies: physicalKey covers the requested rows
	const physical = useMemo(
		() =>
			exactPaths ? installedImageReferences(doc, requested, rows) : undefined,
		[doc, exactPaths, physicalKey],
	);
	return physical ?? ordinary;
}
