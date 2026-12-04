// lib/commcare/multimedia/assetWirePath.ts
//
// The wire-path layer for media: the bridge between a Nova `MediaAssetId`
// (an opaque UUID) and the strings CommCare's wire formats expect.
//
// Two strings per asset, from its wire path:
//
//   - the CCZ entry path / media-suite location: the wire path itself,
//     `commcare/<hash><ext>` (content-hash-keyed, so stable and
//     deterministic across compiles) unless the export's target holds
//     another path for the file (one that came in from CommCare HQ keeps
//     its HQ path, in whatever directory HQ holds it);
//   - the `jr://file/...` reference used inside itext `<value>`,
//     `<media_image>`/`<media_audio>` locales, enum-image templates,
//     and the app-logo profile property.
//
// CommCare resolves a `jr://file/<dir>/<name>` reference to the installed
// file at `<dir>/<name>` under the app's storage root, where the media
// suite's `../../<dir>` installs it (`mediaSuiteXml.ts`).
// commcare-core's `BasicInstaller::install` returns false on the
// remote-authority branch, so the media-suite resource emits an
// `authority="local"` location and the compiler writes the bytes into the
// archive. A missing file matters on one runtime alone: an archive install on Core and on Formplayer does not notice a missing
// media file (commcare-core `ArchiveFileReference.doesBinaryExist` answers
// true; formplayer `FormplayerArchiveFileRoot.derive` hands every path an
// `ArchiveFileReference`), while Android unzips the archive and copies each
// file (commcare-android `InstallArchiveActivity`,
// `FileSystemInstaller.install`), so a missing file fails the install there.
// The bundling proof is therefore the media-suite oracle's own
// `bundledPaths` join (`lib/commcare/validator/mediaSuiteOracle.ts`), not
// an install on Core.
//
// This module owns NO bytes and NO CommCare element construction — it's
// the path vocabulary the other helpers (`itextMedia`, `mediaSuiteXml`,
// `navMenuMedia`, `logoEntry`, `imageMapColumn`) build on.

import type { IconRef } from "@/lib/domain/builtinIcons";
import type { MediaKind } from "@/lib/domain/multimedia";
import { isGeneratedMemberPath } from "../cczMembers";
import { xmlTextIssue } from "../xmlText";

/**
 * The `jr://file/` prefix every CommCare media reference carries. A
 * reference is this prefix + the wire path.
 * Verified against `commcare-hq/.../suite_xml/generator.py::media_resources`
 * (the `PREFIX = 'jr://file/'` it strips to compute the install path) and
 * the fixture `tests/data/suite/form_with_media_refs.xml`.
 */
const JR_FILE_PREFIX = "jr://file/";

/**
 * The directory of every content-hash wire path. A path a target holds for
 * a file that came in from CommCare HQ keeps its own directory; the media
 * suite writes each file's directory as its `<media path>`.
 */
const MEDIA_DIR = "commcare";

/**
 * One referenced asset, resolved to everything the wire emitters need.
 * The caller (the compile / upload route, or the bundle builder) loads
 * the asset row from Postgres and — when producing an actual archive —
 * the bytes from GCS, then projects to this shape.
 *
 * `bytes` is optional because not every consumer needs them: the
 * expander emits only references (`jr://file/...` strings) and the
 * HQ-JSON preview needs only paths, while `compileCcz` and the HQ
 * multimedia upload need the bytes to bundle. A consumer that requires
 * bytes and finds them absent throws a compiler-bug (the byte load is
 * the caller's contract, not an emit-time recoverable state).
 */
export interface ResolvedMediaAsset {
	readonly assetId: IconRef;
	readonly retainedSourcePath?: string;
	readonly logoOnlyPlacement?: true;
	/**
	 * HQ's path without `jr://file/`, a directory and a file name: the path
	 * the export's target holds for the file, or `commcare/<contentHash><extension>`.
	 * The CCZ entry path, the bulk-upload ZIP entry and the media-suite
	 * location stem.
	 */
	readonly wirePath: string;
	readonly kind: MediaKind;
	readonly mimeType: string;
	readonly contentHash: string;
	/** Canonical extension for the sniffed MIME, including the leading dot (`.png`). */
	readonly extension: string;
	/** Validated bytes, present only when the consumer will bundle the file. */
	readonly bytes?: Buffer;
	readonly byteSource?: { size: number; open: () => AsyncIterable<Uint8Array> };
}

/**
 * The set of assets an emission run may reference, keyed by `MediaAssetId`.
 *
 * Two modes, distinguished by presence:
 *   - `undefined` — media emission is OFF. The validation loop and any
 *     preview that doesn't load assets pass `undefined`; every emitter
 *     skips media entirely (no references, no media-suite, no
 *     bundled files). The app is still structurally valid; it just
 *     carries no media.
 *   - a `Map` — media emission is ON. The caller has resolved EVERY
 *     asset the doc references (it walked the doc to build this map), so
 *     a referenced `MediaAssetId` that's missing from the map is a
 *     compiler-bug, not a recoverable state — see `requireAssetRef`.
 */
export type AssetManifest = ReadonlyMap<IconRef, ResolvedMediaAsset>;

/**
 * Derive an asset's content-hash wire path, the one it has wherever no
 * target holds another: `commcare/<contentHash><extension>`. `extension`
 * already carries its leading dot (`.png`), so it concatenates directly.
 */
export function wirePathFor(contentHash: string, extension: string): string {
	return `${MEDIA_DIR}/${contentHash}${extension}`;
}

/**
 * Wrap a wire path as the `jr://file/...` reference CommCare resolves at
 * runtime. `wirePath` is a `ResolvedMediaAsset.wirePath`.
 */
export function jrFileRef(wirePath: string): string {
	return `${JR_FILE_PREFIX}${wirePath}`;
}

/** The most code points a held path has, the width of HQ's own path columns. */
const MAX_WIRE_PATH_CODE_POINTS = 255;

/** Any control character: unsafe in a zip entry and in a media suite location. */
const CONTROL = /\p{Cc}/u;

/**
 * A character Python's `str.strip()` removes at either end, less the
 * controls, which `CONTROL` already refuses anywhere. `str.isspace()` holds
 * for exactly `\p{Zs}`, U+2028 (`\p{Zl}`), U+2029 (`\p{Zp}`) and ten
 * controls.
 */
const STRIPPED_AT_AN_END = /^[\p{Zs}\p{Zl}\p{Zp}]|[\p{Zs}\p{Zl}\p{Zp}]$/u;

/**
 * Whether a file can keep this path (HQ's path without `jr://file/`) on a
 * deployment: a directory and a name, no empty, `.` or `..` segment, no
 * backslash and no control character, at most 255 code points, no character
 * at either end that CommCare HQ's bulk upload strips from every zip entry
 * (`CommCareMultimedia.get_form_path`), and text the media suite can serialize
 * as XML. The path cannot name a `.ccz`'s own file or stand under one
 * (`cczMembers.ts::isGeneratedMemberPath`: `<any directory>/app_strings.txt`,
 * `modules-<n>/forms-<n>.xml`, the root files), compared without letter case.
 * A `.ccz` packs media beside those files, and a language or a form can be
 * added after the path is held, so the reservation is by shape.
 */
export function isHoldableWirePath(path: string): boolean {
	if (path.length > 2 * MAX_WIRE_PATH_CODE_POINTS) return false;
	if ([...path].length > MAX_WIRE_PATH_CODE_POINTS) return false;
	if (path.includes("\\") || CONTROL.test(path) || xmlTextIssue(path))
		return false;
	if (STRIPPED_AT_AN_END.test(path)) return false;
	if (isGeneratedMemberPath(path)) return false;
	const segments = path.split("/");
	return (
		segments.length >= 2 &&
		segments.every(
			(segment) => segment !== "" && segment !== "." && segment !== "..",
		)
	);
}

/**
 * The key two held paths share where CommCare HQ's media upload reads them
 * as one: the path with its letters lowered (`toLowerCase`), as the upload
 * matches a path to the app's references. The one key every decision about
 * held paths compares by, in TypeScript; the database's folded index is a
 * floor that folds ASCII letters alone, and no writer matches rows by it.
 */
export function wirePathKey(path: string): string {
	return path.toLowerCase();
}

/**
 * Resolve an `MediaAssetId` to its `jr://file/...` reference against a
 * manifest known to contain it. The caller built the manifest by
 * walking the doc + loading the matching rows; a miss means the doc
 * references an asset the loader couldn't return — a stale ref (deleted
 * row, foreign owner, still `pending`). `requireAssetRef` is the floor:
 * no other layer rejects a stale reference, so the throw surfaces as a
 * compile-time failure.
 *
 * Callers that legitimately have no manifest (media OFF) must guard on
 * `manifest === undefined` BEFORE reaching here — this helper is only
 * for the media-ON path.
 *
 * `assetId` is taken as a plain `string` because that's what the doc
 * carries — the `MediaAssetId` brand is a compile-time-only decoration (the
 * Zod schema is a plain `z.string()`, no transform, so tool-schema JSON
 * generation stays clean), so the manifest key is re-branded here for
 * the lookup.
 */
export function requireAssetRef(
	assetId: IconRef,
	manifest: AssetManifest,
	where: string,
): string {
	const resolved = manifest.get(assetId);
	if (!resolved) {
		// Plain Error matching the project's "validator should have caught
		// this" shape (see e.g. `formActions.ts`'s case-name-field throw):
		// describes the user-data state that caused the failure, names the
		// emit site, and points at the recovery path. The compile route
		// catches and surfaces a generic "Compilation failed" to the
		// client; the full message lands in server logs.
		throw new Error(
			`The blueprint references a media asset that couldn't be loaded (id "${assetId}", at ${where}). ` +
				"The asset may have been deleted from the media library, may still be uploading, " +
				"or may belong to a different owner. Remove the reference or re-upload the asset " +
				"to resolve.",
		);
	}
	return jrFileRef(resolved.wirePath);
}
