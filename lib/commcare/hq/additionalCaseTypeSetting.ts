import { firstAdditionalRecordTypeLostOnEditorSave } from "@/lib/domain/modules";
import { isJsonObject } from "../reader/jsonCursor";

/** The setting affects both Settings saves and the available Search results.
 *  A stored repetition of the primary case type has neither effect. */
export function sourceUsesAdditionalCaseTypeSetting(
	raw: Readonly<Record<string, unknown>>,
): boolean {
	return (
		Array.isArray(raw.modules) &&
		raw.modules.some((menu) => {
			if (!isJsonObject(menu) || !isJsonObject(menu.search_config))
				return false;
			const types = menu.search_config.additional_case_types;
			return (
				Array.isArray(types) &&
				types.some(
					(type) =>
						typeof type === "string" && type !== "" && type !== menu.case_type,
				)
			);
		})
	);
}

/** An editor save uses the stored list, including repetitions of the
 *  primary type that Nova's list omits. */
export function sourceSettingsWouldDropAdditionalCaseTypes(
	raw: Readonly<Record<string, unknown>>,
): boolean {
	const menus = Array.isArray(raw.modules) ? raw.modules.filter(isJsonObject) : [];
	const offered = new Set(menus.flatMap((menu) => typeof menu.case_type === "string" ? [menu.case_type] : []));
	return menus.some((menu) => {
		if (!isJsonObject(menu.search_config)) return false;
		const rawTypes = menu.search_config.additional_case_types;
		return (
			Array.isArray(rawTypes) &&
			firstAdditionalRecordTypeLostOnEditorSave(
				rawTypes.filter((type): type is string => typeof type === "string"),
				offered,
			) !== undefined
		);
	});
}
