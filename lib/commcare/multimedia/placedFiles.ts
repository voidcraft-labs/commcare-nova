import { v5 } from "uuid";
import type { PersistableDoc } from "@/lib/domain/blueprint";
import type { IconRef } from "@/lib/domain/builtinIcons";
import { activeRetainedMediaPlacements } from "@/lib/domain/mediaPlacement";
import { asMediaAssetId } from "@/lib/domain/multimedia";
import {
	type AssetManifest,
	isHoldableWirePath,
	jrFileRef,
	type ResolvedMediaAsset,
	wirePathFor,
	wirePathKey,
} from "./assetWirePath";

const JR_FILE = "jr://file/";
const MEDIA_PATH_NAMESPACE = "57a54824-e23d-57bc-b09f-ce4b852f6193";
const DERIVED_PATH = /^commcare\/[0-9a-f]{64}\.[a-z0-9]+$/i;

/** This identity exists only inside the wire manifest. Each entry still refers
 * to the same Project-authorized asset and opens the same byte source. */
function retainedFileKey(asset: IconRef, sourcePath: string) {
	return asMediaAssetId(
		v5(JSON.stringify([asset, sourcePath]), MEDIA_PATH_NAMESPACE),
	);
}

/** Preserve independent physical entries for a file whose saved paths
 * participate differently in installation. Unsafe or colliding archive
 * names receive a stable address specific to the retained path. */
export function withPlacedMediaFiles(
	doc: PersistableDoc,
	manifest: AssetManifest,
): AssetManifest {
	const placements = [...activeRetainedMediaPlacements(doc).values()];
	if (placements.length === 0) return manifest;
	const entries = new Map(manifest);
	const filenames = new Map(
		[...manifest.values()].map((asset) => [wirePathKey(asset.wirePath), asset]),
	);
	const byPath = Map.groupBy(placements, ({ asset, sourcePath }) =>
		retainedFileKey(asset, sourcePath),
	);
	// Authored carriers with no saved placement use their own ordinary file.
	// A carried HQ path can still be absent from an installation that needs
	// those authored carriers. Give the fallback an independent address.
	for (const { asset, sourcePath } of placements) {
		const file = entries.get(asset);
		if (!file || jrFileRef(file.wirePath) !== sourcePath) continue;
		filenames.delete(wirePathKey(file.wirePath));
		const base = `commcare/${file.contentHash}-asset`;
		let wirePath = base + file.extension;
		for (let duplicate = 2; filenames.has(wirePathKey(wirePath)); duplicate++)
			wirePath = `${base}-${duplicate}${file.extension}`;
		const fallback = { ...file, wirePath };
		entries.set(asset, fallback);
		filenames.set(wirePathKey(wirePath), fallback);
	}
	for (const [key, sites] of [...byPath].sort(([, [left]], [, [right]]) =>
		left.sourcePath < right.sourcePath
			? -1
			: left.sourcePath > right.sourcePath
				? 1
				: 0,
	)) {
		if (manifest.has(key)) continue;
		const [first] = sites;
		const { sourcePath } = first;
		const file = entries.get(first.asset);
		if (!file) continue;
		const path = sourcePath.startsWith(JR_FILE)
			? sourcePath.slice(JR_FILE.length)
			: "";
		if (path === file.wirePath) continue;

		const occupied = (name: string) => filenames.has(wirePathKey(name));
		let wirePath = path;
		if (
			!isHoldableWirePath(path) ||
			(DERIVED_PATH.test(path) &&
				path !== wirePathFor(file.contentHash, file.extension)) ||
			occupied(path)
		) {
			const identity = v5(sourcePath, MEDIA_PATH_NAMESPACE);
			const base = `commcare/${file.contentHash}-${identity}`;
			wirePath = base + file.extension;
			for (let duplicate = 2; occupied(wirePath); duplicate++)
				wirePath = `${base}-${duplicate}${file.extension}`;
		}
		const placement: ResolvedMediaAsset = {
			...file,
			wirePath,
			retainedSourcePath: sourcePath,
			...(sites.every(({ site }) => site.kind === "logo") && {
				logoOnlyPlacement: true,
			}),
		};
		entries.set(key, placement);
		filenames.set(wirePathKey(wirePath), placement);
	}
	return entries;
}

export function placedMediaRef(
	asset: IconRef,
	sourcePath: string | undefined,
	manifest: AssetManifest,
): string | undefined {
	if (sourcePath === undefined) return undefined;
	const file =
		manifest.get(retainedFileKey(asset, sourcePath)) ?? manifest.get(asset);
	return file && jrFileRef(file.wirePath);
}
