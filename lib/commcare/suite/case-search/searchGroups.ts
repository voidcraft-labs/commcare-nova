import {
	type SearchInputDef,
	type SearchInputGroup,
	type Uuid,
	searchInputGroupHintUnitId,
	searchInputGroupKeyIdentity,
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
	const keyByField = new Map(
		searchInputs.map((input) => [input.uuid, searchInputRequestKey(input)]),
	);
	const fieldKeys = new Set(keyByField.values());
	let row = 0;
	const positions = groups.map((group) => {
		const position = row;
		row += 1 + group.inputs.length;
		return position;
	});
	let spare = row;
	const independentKeys = new Map<Uuid, string>();
	return groups.map((group, index) => {
		const identity = searchInputGroupKeyIdentity(group);
		let key =
			group.sharedLabelWith === undefined
				? independentKeys.get(identity)
				: keyByField.get(group.sharedLabelWith);
		if (key === undefined) {
			key = `group_header_${positions[index]}`;
			while (fieldKeys.has(key)) key = `group_header_${spare++}`;
			independentKeys.set(identity, key);
		}
		return {
			...group,
			key,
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
