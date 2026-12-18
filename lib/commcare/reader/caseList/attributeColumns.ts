/**
 * The case attribute a column reads as `@<name>`, and the column a reading
 * gives a calculated column that reads it alone.
 */
import {
	type CaseListConfig,
	type Column,
	EXPRESSION_ONLY_COLUMN_PROPERTIES,
} from "@/lib/domain";
import { shortColumnDisplay } from "@/lib/domain/caseListOrder";
import { detailTabOrdersBy } from "@/lib/domain/detailTabs";

/**
 * The case attributes Nova's property columns write as `@<name>`: the case's
 * id alone (`EXPRESSION_ONLY_COLUMN_PROPERTIES`). A column over `status` or
 * `owner_id` is the property field HQ's Case List page stores, so a stored
 * `@status` or `@owner_id` is a calculated column Nova prints as it stands.
 */
export const ATTRIBUTE_PROPERTIES: ReadonlySet<string> =
	EXPRESSION_ONLY_COLUMN_PROPERTIES;

/**
 * The attribute a calculated column of a menu of `caseType` reads alone, or
 * undefined: Nova writes such a column as the expression `@<name>` with the
 * `plain` format, which is the plain column over that attribute, so a reading
 * gives it as that plain column (`columns.ts::readDetailColumn`). A format
 * or loading choice keeps the calculation only on the screen that prints
 * it. Without a screen, use the identity of the authored column.
 */
export function calculatedAttributeField(
	column: Column,
	caseType: string | undefined,
	config: CaseListConfig,
	screen?: "results" | "details",
): string | undefined {
	if (
		column.kind !== "calculated" ||
		column.searchResultCalculation !== undefined ||
		column.expression.kind !== "term"
	)
		return undefined;
	const read = column.expression.term;
	if (
		read.kind !== "prop" ||
		read.via !== undefined ||
		(read.caseType !== undefined && read.caseType !== caseType) ||
		!ATTRIBUTE_PROPERTIES.has(read.property)
	)
		return undefined;
	if (
		(column.loadBehavior !== undefined ||
			column.showAs !== undefined ||
			column.texts !== undefined) &&
		((screen !== "details" &&
			shortColumnDisplay(config, column) === "visible") ||
			(screen !== "results" &&
				column.visibleInDetail !== false &&
				!detailTabOrdersBy(config, column.uuid)))
	)
		return undefined;
	return read.property;
}

/** The raw short field and the displayed calculation need separate
 * identities even on a list without any tabs. */
export function splitAttributeOnResults(
	column: Column,
	caseType: string | undefined,
	config: CaseListConfig,
): boolean {
	return (
		column.kind === "calculated" &&
		column.visibleInDetail !== false &&
		shortColumnDisplay(config, column) === "hidden" &&
		calculatedAttributeField(column, caseType, config, "results") !==
			undefined &&
		calculatedAttributeField(column, caseType, config, "details") === undefined
	);
}
