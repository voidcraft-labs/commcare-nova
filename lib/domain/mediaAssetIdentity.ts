import { z } from "zod";
import { CANONICAL_UUID_PATTERN } from "./uuid";

/**
 * Branded identifier for a stored media asset. Distinct from any
 * other UUID brand in the codebase (field uuids, app ids, etc.) so
 * the compiler catches accidental cross-domain reference.
 *
 * Uploaded assets share Nova's canonical lowercase RFC UUID syntax, while
 * retaining a distinct brand so an entity UUID cannot satisfy a media slot.
 * Built-in images are a separate closed `BuiltinIconRef` vocabulary in
 * `builtinIcons.ts`; they never pass this parser.
 */
export const mediaAssetIdSchema = z
	.string()
	.regex(
		CANONICAL_UUID_PATTERN,
		"Expected a canonical lowercase uploaded-media UUID.",
	)
	.brand<"MediaAssetId">();
export type MediaAssetId = z.infer<typeof mediaAssetIdSchema>;

/**
 * Parse and narrow untrusted input. This rejects rather than lowercasing or
 * otherwise normalizing; every route, tool, database projection, and carrier
 * therefore sees one spelling.
 */
export function asMediaAssetId(s: string): MediaAssetId {
	return mediaAssetIdSchema.parse(s);
}
