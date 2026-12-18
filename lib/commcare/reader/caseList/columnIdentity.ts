import type { CaseListConfig, CaseType, Column } from "@/lib/domain";
import {
	casePropertyShowsOptionLabels,
	shortColumnDisplay,
} from "@/lib/domain/caseListOrder";
import { casePropertyIn } from "@/lib/domain/caseTypes";
import { columnPropertyCaseType } from "@/lib/domain/columnRelation";
import { detailTabOrdersBy } from "@/lib/domain/detailTabs";
import { calculatedAttributeField } from "./attributeColumns";

/** Use the same physical pair for matching and for reassigning ordinals
 * when invisible columns move to the end of a screen. */
export function storedColumnIdentity(
	column: Column,
	origin: string | undefined,
	caseTypes: readonly CaseType[],
	config: CaseListConfig,
) {
	const attribute = calculatedAttributeField(column, origin, config);
	return attribute === undefined
		? {
				kind: storedColumnKind(column, origin, caseTypes, config),
				field: column.kind === "calculated" ? "" : column.field,
			}
		: { kind: "plain" as const, field: attribute };
}

/** A hidden Results field and a tab's ordering field carry only the raw value. */
export function columnShowsProperty(column: Column, config: CaseListConfig) {
	return (
		shortColumnDisplay(config, column) === "visible" ||
		(column.visibleInDetail !== false &&
			!detailTabOrdersBy(config, column.uuid))
	);
}

/** Two plain columns over one property can be physically distinct in HQ. A label
 * expression and a raw stored field stay distinguishable after a worker layout edit. */
export function storedColumnKind(
	column: Column,
	start: string | undefined,
	caseTypes: readonly CaseType[],
	config: CaseListConfig,
	detail = false,
) {
	if (column.kind === "id-mapping" && column.behavior === "first-match")
		return "conditional-label" as const;
	if (column.kind === "calculated" && column.showAs === "formatted-text")
		return "calculated-formatted-text" as const;
	if (
		column.kind !== "plain" ||
		column.showChoice === "saved-value" ||
		(detail
			? detailTabOrdersBy(config, column.uuid)
			: !columnShowsProperty(column, config))
	)
		return column.kind;
	const owner = columnPropertyCaseType(column, start, caseTypes);
	const property =
		owner === undefined
			? undefined
			: casePropertyIn(caseTypes, owner, column.field);
	return casePropertyShowsOptionLabels(property)
		? ("choice-label" as const)
		: ("plain" as const);
}
