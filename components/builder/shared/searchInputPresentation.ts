// Search-input identity belongs to the Expression AST, while its authored label
// belongs to the editor. Keep those concerns separate: type checking resolves
// by UUID, and every visible surface asks this helper for the label.

import type { SearchInputDecl } from "@/lib/domain/expression";
import { humanizeId } from "@/lib/domain/idSlug";

export type EditorSearchInputDecl = SearchInputDecl & {
	readonly label?: string;
};

/** Match duplicates across the whole Search even when a menu can offer
 * only some answers. Build once per list, including its current selection. */
export function searchInputLabels(
	inputs: readonly EditorSearchInputDecl[],
): (uuid: string) => string {
	const names = new Map<
		string,
		{ label: string; fallback: string; key: string }
	>();
	const counts = new Map<string, number>();
	for (const input of inputs) {
		const fallback = humanizeId(input.name);
		const label = input.label?.trim() || fallback;
		const key = label.toLocaleLowerCase();
		counts.set(key, (counts.get(key) ?? 0) + 1);
		if (!names.has(input.uuid)) names.set(input.uuid, { label, fallback, key });
	}
	return (uuid) => {
		const input = names.get(uuid);
		if (!input?.label) return "Search field";
		const { label, key } = input;
		const fallback = input.fallback || "Search field";
		if (label === fallback || (counts.get(key) ?? 0) < 2) return label;
		return `${label} (${fallback})`;
	};
}

export function searchInputDisplayLabel(
	uuid: string,
	inputs: readonly EditorSearchInputDecl[],
): string {
	return searchInputLabels(inputs)(uuid);
}
