import {
	isOrdinaryCaseSearchConfig,
	type Module,
	type SearchFilter,
	type SearchRequestOrder,
	searchInputRequestKey,
	searchInputSendsAnswer,
} from "./modules";

export function moduleAllowsSearchIndexFallback(module: Module): boolean {
	const search = module.caseSearchConfig;
	return (
		isOrdinaryCaseSearchConfig(search) &&
		!search.projectSearch &&
		!(module.caseListConfig?.searchInputs ?? []).some(
			(input) =>
				searchInputSendsAnswer(input) &&
				[
					"commcare_sort",
					"x_commcare_endpoint_id",
					"x_commcare_data_registry",
				].includes(searchInputRequestKey(input)),
		)
	);
}

export function searchOrderResetPosition(
	filters: readonly SearchFilter[],
): number {
	return filters.findLastIndex(
		(filter) =>
			"order" in filter &&
			filter.order.some((term) => term.comparison === "indexed-fallback"),
	);
}

type EffectiveOrderTerm = SearchRequestOrder[number] & { missing?: "last" };

/** HQ discards every earlier sort at the blank built-in comparison, then
 * appends the remaining ordinary terms in their request order. */
export function effectiveSearchOrder(
	filters: readonly SearchFilter[],
	dedicated: readonly SearchRequestOrder[number][],
): EffectiveOrderTerm[] {
	const order = filters.flatMap((filter) =>
		"order" in filter ? filter.order : [],
	);
	const resetPosition = order.findLastIndex(
		(term) => term.comparison === "indexed-fallback",
	);
	return [
		...order
			.slice(Math.max(resetPosition, 0))
			.flatMap((term): EffectiveOrderTerm[] =>
				term.comparison === "indexed-fallback"
					? (["number", "date", "text"] as const).map((comparison) => ({
							property: term.property,
							...(term.literalKey && { literalKey: term.literalKey }),
							...(term.recordName && { recordName: true as const }),
							direction: term.direction,
							comparison,
							missing: "last",
						}))
					: term.comparison === "discarded"
						? []
						: [term],
			),
		...dedicated,
	];
}
