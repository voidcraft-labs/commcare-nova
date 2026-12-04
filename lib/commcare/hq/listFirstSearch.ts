import { type BlueprintDoc, effectiveCaseSearchConfig } from "@/lib/domain";
import type { WireIdentity } from "../wireIdentity";
import type { HqAppSource } from "./appSource";

/** Menu positions whose saved inline setting the prepared Nova document would drop. */
export function unheldListFirstSearchPositions(
	doc: BlueprintDoc,
	identity: WireIdentity,
	source: HqAppSource,
): readonly number[] {
	if (!Array.isArray(source.raw.modules)) return [];
	const byWireId = new Map(
		doc.moduleOrder.map((uuid) => [
			identity.moduleUniqueId(uuid),
			doc.modules[uuid],
		]),
	);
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
			("auto_launch" in config && config.auto_launch === true)
		)
			return [];
		const held = byWireId.get(menu.uniqueId);
		if (!held) return [];
		const search = effectiveCaseSearchConfig(held);
		return search?.formsReadSearch || search?.inactiveFormsReadSearch
			? []
			: [position];
	});
}
