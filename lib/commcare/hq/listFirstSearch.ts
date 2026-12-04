import { type BlueprintDoc, effectiveCaseSearchConfig } from "@/lib/domain";
import type { WireIdentity } from "../wireIdentity";
import type { HqAppSource } from "./appSource";

/** Menu positions whose saved inline setting the prepared Nova document would drop. */
export const LIST_FIRST_SEARCH_LOSS =
	"Publishing would remove a saved setting for forms that use Search results.";

/** HQ's editor keeps these preferences even when the menu offers no Search. */
export function inactiveInlineSearchSettings(config: unknown) {
	if (!config || typeof config !== "object") return undefined;
	const search = config as Record<string, unknown>;
	if (
		search.inline_search !== true ||
		[search.properties, search.default_properties].some(
			(rows) => Array.isArray(rows) && rows.length > 0,
		)
	)
		return undefined;
	return {
		opensSearchFirst: search.auto_launch === true,
		showsDefaultResults: search.default_search === true,
	};
}

type SearchDocument = {
	readonly doc: BlueprintDoc;
	readonly identity: WireIdentity;
};

export function unheldListFirstSearchPositions(
	doc: BlueprintDoc,
	identity: WireIdentity,
	source: HqAppSource,
	reference?: SearchDocument,
): readonly number[] {
	if (!Array.isArray(source.raw.modules)) return [];
	const heldFlags = ({ doc, identity }: SearchDocument) =>
		new Set(
			doc.moduleOrder.flatMap((uuid) => {
				const menu = doc.modules[uuid];
				const search = effectiveCaseSearchConfig(menu);
				return search?.formsReadSearch ||
					search?.inactiveFormsReadSearch ||
					(!search && menu.heldInactiveSearchInline)
					? [identity.moduleUniqueId(uuid)]
					: [];
			}),
		);
	const currentFlags = heldFlags({ doc, identity });
	const referenceFlags = reference && heldFlags(reference);
	return source.modules.flatMap((menu, position) => {
		const raw: unknown = (source.raw.modules as readonly unknown[])[position];
		const config =
			raw && typeof raw === "object" && "search_config" in raw
				? raw.search_config
				: undefined;
		if (
			!menu.uniqueId ||
			!config ||
			typeof config !== "object" ||
			!("inline_search" in config) ||
			config.inline_search !== true ||
			("auto_launch" in config &&
				config.auto_launch === true &&
				!inactiveInlineSearchSettings(config))
		)
			return [];
		return currentFlags.has(menu.uniqueId) || referenceFlags?.has(menu.uniqueId)
			? []
			: [position];
	});
}
