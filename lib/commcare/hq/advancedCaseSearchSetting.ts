import { firstAdditionalRecordTypeLostOnEditorSave } from "@/lib/domain/modules";
import { isJsonObject } from "../reader/jsonCursor";

function sourceMenus(raw: Readonly<Record<string, unknown>>) {
	return Array.isArray(raw.modules) ? raw.modules.filter(isJsonObject) : [];
}

function typeOwner(
	menus: readonly Readonly<Record<string, unknown>>[],
	menu: Readonly<Record<string, unknown>>,
) {
	return menu.doc_type === "ShadowModule"
		? menus.find((candidate) => candidate.unique_id === menu.source_module_id)
		: menu;
}

function namesAnotherType(
	owner: Readonly<Record<string, unknown>> | undefined,
) {
	if (!owner || !isJsonObject(owner.search_config)) return false;
	const types = owner.search_config.additional_case_types;
	return (
		Array.isArray(types) &&
		types.some(
			(type) =>
				typeof type === "string" && type !== "" && type !== owner.case_type,
		)
	);
}

/** A shadow inherits the record types its source offers. */
export function sourceOffersAdditionalCaseTypes(
	raw: Readonly<Record<string, unknown>>,
	menuId: string,
): boolean {
	const menus = sourceMenus(raw);
	const menu = menus.find((one) => one.unique_id === menuId);
	return menu !== undefined && namesAnotherType(typeOwner(menus, menu));
}

/** The project setting affects Settings saves, standalone Search choices,
 * and automatic Search after clearing the prompts. */
export function sourceUsesAdvancedCaseSearchSetting(
	raw: Readonly<Record<string, unknown>>,
): boolean {
	if (sourceSettingsWouldDropAdditionalCaseTypes(raw)) return true;
	const menus = sourceMenus(raw);
	return menus.some((menu) => {
		const config = menu.search_config;
		return (
			isJsonObject(config) &&
			[config.properties, config.default_properties].some(
				(rows) => Array.isArray(rows) && rows.length > 0,
			) &&
			(config.search_on_clear === true ||
				(Array.isArray(config.properties) &&
					config.properties.some(
						(row) =>
							isJsonObject(row) &&
							row.is_group !== true &&
							typeof row.default_value === "string" &&
							row.default_value.trim() !== "",
					)) ||
				(!(config.auto_launch === true && config.inline_search === true) &&
					namesAnotherType(typeOwner(menus, menu))))
		);
	});
}

/** HQ only offers the setting on non-survey, non-shadow menus.
 * Advanced menus never count as surveys, even with a blank saved type. */
export function hasAdditionalCaseTypeSettings(
	docType: unknown,
	caseType: unknown,
) {
	return (
		docType !== "ShadowModule" &&
		(docType === "AdvancedModule" || caseType !== "")
	);
}

/** An editor save uses the stored list, including repetitions of the
 * primary type that Nova's list omits. */
export function sourceSettingsWouldDropAdditionalCaseTypes(
	raw: Readonly<Record<string, unknown>>,
): boolean {
	const menus = sourceMenus(raw);
	const offered = new Set(
		menus.flatMap((menu) =>
			typeof menu.case_type === "string" ? [menu.case_type] : [],
		),
	);
	return menus.some((menu) => {
		if (
			!hasAdditionalCaseTypeSettings(menu.doc_type, menu.case_type) ||
			!isJsonObject(menu.search_config)
		)
			return false;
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
