/**
 * Derived CommCare profile properties owned by Nova.
 *
 * These wire properties come from the authored app and its retained Search
 * result mode. The keys themselves belong to CommCare's profile. The
 * direct-update path uses the exported key tuple as its complete allowlist:
 * it may replace or remove only these keys while preserving every profile
 * value owned by the target project space.
 */

import { type BlueprintDoc, effectiveCaseSearchConfig } from "@/lib/domain";
import { moduleCaseTypeForActions } from "./formLinkProjection";

export const NOVA_OWNED_DERIVED_PROFILE_PROPERTY_KEYS = [
	"cc-index-case-search-results",
] as const;

export type NovaOwnedDerivedProfilePropertyKey =
	(typeof NOVA_OWNED_DERIVED_PROFILE_PROPERTY_KEYS)[number];

export type NovaDerivedProfileProperties = Partial<
	Record<NovaOwnedDerivedProfilePropertyKey, "yes">
>;

/**
 * Whether the app emits at least one real remote Search workflow: a menu that
 * lists cases and holds a search. A menu that lists no cases
 * (`moduleCaseTypeForActions` gives no type, the gate both exports read) writes
 * no remote request whatever search it holds: the HQ JSON keeps CommCare HQ's
 * default `search_config` there and the local suite builds no search for it.
 */
export function hasEffectiveSearch(doc: BlueprintDoc): boolean {
	return doc.moduleOrder.some((moduleUuid) => {
		const module = doc.modules[moduleUuid];
		return (
			module !== undefined &&
			effectiveCaseSearchConfig(module) !== undefined &&
			moduleCaseTypeForActions(doc, moduleUuid) !== ""
		);
	});
}

/** Whether a CommCare HQ app source's profile asks Formplayer to index
 *  Search results; HQ honours the setting only for the exact value "yes". */
export function profileRequestsSearchIndexing(source: unknown): boolean {
	if (typeof source !== "object" || source === null) return false;
	const profile = (source as { readonly profile?: unknown }).profile;
	if (typeof profile !== "object" || profile === null) return false;
	const properties = (profile as { readonly custom_properties?: unknown })
		.custom_properties;
	return (
		typeof properties === "object" &&
		properties !== null &&
		(properties as Record<string, unknown>)[
			NOVA_OWNED_DERIVED_PROFILE_PROPERTY_KEYS[0]
		] === "yes"
	);
}

function requestsSearchIndexing(doc: BlueprintDoc): boolean {
	return (
		doc.appSettings.searchResultMode !== "unindexed" && hasEffectiveSearch(doc)
	);
}

/**
 * Project the profile optimization justified by the current document.
 *
 * CommCare uses this property to index cases returned by remote Search in its
 * temporary case storage. It does not request, schedule, or imitate a sync.
 * Formplayer is its one reader, and reads it only while it fetches a remote
 * request's results, so an app that writes no remote request has no use for it.
 */
export function derivedProfileProperties(
	doc: BlueprintDoc,
): Readonly<Record<string, string>> {
	return requestsSearchIndexing(doc)
		? ({
				"cc-index-case-search-results": "yes",
			} satisfies NovaDerivedProfileProperties)
		: {};
}
