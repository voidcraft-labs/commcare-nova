import type { BlueprintDoc } from "@/lib/domain/blueprint";
import { entrySelections } from "@/lib/domain/entryDatumSupplies";
import { formRouteUuids } from "@/lib/domain/listedForms";
import type { Uuid } from "@/lib/domain/uuid";

/**
 * The complete closed namespace CommCare Core materializes under
 * `instance('commcaresession')/session/context`.
 *
 * Nova's typed authoring enum names the same seven fields; raw XPath still
 * has to see every node Core recognizes.
 */
export const COMMCARE_SESSION_CONTEXT_FIELDS = [
	"deviceid",
	"appversion",
	"username",
	"userid",
	"drift",
	"window_width",
	"applanguage",
] as const;

/**
 * The context fields a session can lack, which Nova reads under the count
 * guard (`xpath/wire/emptyRows.ts::guardAbsentNode`). Core's
 * `SessionInstanceBuilder.addData` writes no node for a null value: Android
 * builds its session with no width, and Web Apps sends one only with a menu
 * request; the language comes from the request thread's localizer. `drift`
 * is always written, and the other four are supplied on both platforms.
 */
export const ABSENT_CAPABLE_SESSION_CONTEXT_FIELDS = [
	"window_width",
	"applanguage",
] as const;

/**
 * The session data node that holds a case list's typed search text:
 * `session/data/stringquery`, which Core writes for every frame step that
 * carries a last query (`SessionInstanceBuilder.addUserQueryData`) and only
 * Android sets (`CommCareActivity.saveLastQueryString`).
 */
export const CASE_LIST_SEARCH_TEXT_DATA_NAME = "stringquery";

/** The count of distinct keys returned by Android's companion lookup for a selection. */
export const CASE_LIST_LOOKUP_COUNT_DATA_NAME = "fingerprintquery";
export const SHARED_COMPANION_VALUES_MESSAGE =
	"This entry shares its opening value with companion results. You can read them together with case-list-lookup-values().";

/** A named opening value can occupy the same native slot as the ordered
 * companion results. Detect the collision across the form's listing routes. */
export function companionOpeningCanHaveResults(
	doc: BlueprintDoc,
	module: Uuid,
	form: Uuid,
): boolean {
	return formRouteUuids(doc, module, form).some((route) =>
		entrySelections(doc, { kind: "form", module: route, form }).some(
			(selection) =>
				doc.modules[selection.module]?.caseListConfig?.deviceLookup !==
				undefined,
		),
	);
}

export function hasCompanionOpeningValue(
	doc: BlueprintDoc,
	form: Uuid,
): boolean {
	return (
		doc.forms[form]?.computedDatums?.some(
			(value) => value.key === CASE_LIST_LOOKUP_COUNT_DATA_NAME,
		) === true
	);
}
