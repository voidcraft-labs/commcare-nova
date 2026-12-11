import { z } from "zod";

export const MANUAL_LOOKUP_MANIFEST = "lookup-install.json";
export const MANUAL_LOOKUP_INSTALL_PATH = "/build/install-lookup-data";

export const manualLookupManifestSchema = z.strictObject({
	version: z.literal(2),
	appId: z.string().min(1).max(128),
	documentRevision: z.number().int().nonnegative(),
	dataRevision: z.string().regex(/^\d{1,19}$/),
	digest: z.string().regex(/^[0-9a-f]{64}$/),
});

export type ManualLookupManifest = z.infer<typeof manualLookupManifestSchema>;

/** What a person reads for an install file an earlier Nova wrote, whose plan
 * this Nova no longer reads. */
export const EARLIER_MANUAL_LOOKUP_MANIFEST = `This “${MANUAL_LOOKUP_MANIFEST}” came from an earlier version of Nova, which planned the install another way. You can download the app file again in Publish and choose the “${MANUAL_LOOKUP_MANIFEST}” inside it.`;

/** An install file as the installer page and its route read it. */
export function readManualLookupManifest(
	value: unknown,
):
	| { readonly kind: "read"; readonly manifest: ManualLookupManifest }
	| { readonly kind: "earlier" }
	| { readonly kind: "unreadable" } {
	const parsed = manualLookupManifestSchema.safeParse(value);
	if (parsed.success) return { kind: "read", manifest: parsed.data };
	return typeof value === "object" &&
		value !== null &&
		"version" in value &&
		value.version === 1
		? { kind: "earlier" }
		: { kind: "unreadable" };
}
