import {
	type SearchInputDef,
	type SearchInputGroup,
	searchGroupLabelShares,
	searchInputGroupHintUnitId,
	searchInputGroupLabelUnitId,
	searchInputGroupsWithMembers,
	searchInputRequestKey,
} from "@/lib/domain";
import { el } from "../../elementBuilders";

/** Keep a shared label key. Give each independent group an unused positional key. */
export function groupedSearchWire(
	searchInputs: readonly SearchInputDef[],
	searchInputGroups: readonly SearchInputGroup[] | undefined,
) {
	const config = { searchInputs, searchInputGroups };
	const groups = searchInputGroupsWithMembers(config);
	const shares = new Map(
		searchGroupLabelShares(config).map((share) => [share.group, share]),
	);
	const fields = new Set(searchInputs.map(searchInputRequestKey));
	let row = 0;
	const positions = groups.map((group) => {
		const position = row;
		row += 1 + group.inputs.length;
		return position;
	});
	let spare = row;
	return groups.map((group, index) => {
		const share = shares.get(group.uuid);
		let key =
			share === undefined
				? `group_header_${positions[index]}`
				: searchInputRequestKey(share.field);
		if (share === undefined)
			while (fields.has(key)) key = `group_header_${spare++}`;
		return {
			...group,
			key,
			share,
			labelUnit: searchInputGroupLabelUnitId(group.uuid),
			hintUnit:
				group.hint === undefined
					? undefined
					: searchInputGroupHintUnitId(group.uuid),
		};
	});
}

/** Physical order of the editor's rows, including headings. Their order
 * decides which row supplies each shared key in the app's language tables. */
export function searchRowsWire(
	searchInputs: readonly SearchInputDef[],
	searchInputGroups: readonly SearchInputGroup[] | undefined,
) {
	if (searchInputGroups === undefined)
		return searchInputs.map((input) => ({
			kind: "field" as const,
			input,
			groupKey: undefined,
		}));
	return groupedSearchWire(searchInputs, searchInputGroups).flatMap((group) => [
		{ kind: "heading" as const, group },
		...group.inputs.map((input) => ({
			kind: "field" as const,
			input,
			groupKey: group.key,
		})),
	]);
}

export function searchGroupLocaleId(moduleId: string, key: string): string {
	return `search_property.${moduleId}.${key}`;
}

export function searchGroupElement(moduleId: string, key: string) {
	const localeId = searchGroupLocaleId(moduleId, key);
	return {
		localeId,
		element: el("group", { key }, [
			el("display", {}, [el("text", {}, [el("locale", { id: localeId })])]),
		]),
	};
}
