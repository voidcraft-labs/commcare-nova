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
