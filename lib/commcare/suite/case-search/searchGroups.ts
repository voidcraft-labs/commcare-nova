import {
	type SearchInputDef,
	type SearchInputGroup,
	searchInputGroupHintUnitId,
	searchInputGroupKeyIdentity,
	searchInputGroupLabelUnitId,
	searchInputRequestKey,
	searchInputRowsInSavedOrder,
} from "@/lib/domain";
import { el } from "../../elementBuilders";

/** Keep a shared label key. Give each independent group an unused positional key. */
export function groupedSearchWire(
	searchInputs: readonly SearchInputDef[],
	searchInputGroups: readonly SearchInputGroup[] | undefined,
) {
	const config = { searchInputs, searchInputGroups };
	const rows = searchInputRowsInSavedOrder(config);
	const keyByField = new Map(
		searchInputs.map((input) => [input.uuid, searchInputRequestKey(input)]),
	);
	const assignedKeys = new Set(keyByField.values());
	for (const input of searchInputs)
		if (input.savedGroupKey !== undefined)
			assignedKeys.add(input.savedGroupKey);
	for (const group of searchInputGroups ?? []) {
		if (group.savedGroupKey !== undefined)
			assignedKeys.add(group.savedGroupKey);
		if (group.savedLabelKey !== undefined)
			assignedKeys.add(group.savedLabelKey);
	}
	let spare = rows.length;
	const independentKeys = new Map<string, string>();
	return rows.flatMap((row, position) => {
		if (row.kind !== "heading") return [];
		const { group } = row;
		const identity = searchInputGroupKeyIdentity(group);
		let key =
			group.savedGroupKey ??
			(group.sharedLabelWith === undefined
				? independentKeys.get(identity)
				: keyByField.get(group.sharedLabelWith));
		if (key === undefined) {
			key = `group_header_${position}`;
			while (assignedKeys.has(key)) key = `group_header_${spare++}`;
			independentKeys.set(identity, key);
		}
		return [
			{
				...group,
				key,
				labelKey: group.savedLabelKey ?? key,
				labelUnit: searchInputGroupLabelUnitId(group.uuid),
				hintUnit:
					group.hint === undefined
						? undefined
						: searchInputGroupHintUnitId(group.uuid),
			},
		];
	});
}

/** Physical order of the editor's rows, including headings. Their order
 * decides which row supplies each shared key in the app's language tables. */
export function searchRowsWire(
	searchInputs: readonly SearchInputDef[],
	searchInputGroups: readonly SearchInputGroup[] | undefined,
) {
	const rows = searchInputRowsInSavedOrder({ searchInputs, searchInputGroups });
	const byUuid = new Map(
		groupedSearchWire(searchInputs, searchInputGroups).map((group) => [
			group.uuid,
			group,
		]),
	);
	return rows.map((row) => {
		if (row.kind === "field")
			return {
				...row,
				groupKey:
					row.input.group === undefined
						? row.input.savedGroupKey
						: byUuid.get(row.input.group)?.key,
			};
		const group = byUuid.get(row.group.uuid);
		if (group === undefined)
			throw new Error("A physical Search row has no matching heading.");
		return { kind: "heading" as const, group };
	});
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
