import {
	columnCaseScopes,
	detailColumnRowScope,
} from "@/lib/domain/expression/detailRowScope";
/**
 * Rule: every projected non-calculated column on
 * `caseListConfig.columns` carries a `field` that resolves to a property the
 * case type it reads admits: the module's own, or the type its `via` walk
 * reaches (`columnPropertyCaseType`; a walk that reaches none is
 * `columnRelation`'s finding)
 * — declared on `ct.properties[]`, written to that case type by a case
 * operation, or part of CommCare's standard set (`case_name`,
 * `date_opened`, …).
 *
 * `caseListConfig` carries one columns array — display + sort + calc +
 * visibility, all together. Calculated columns are the lone arm
 * without a `field` slot (their expression is the source); the field-
 * reference check skips them and leaves their property resolution to
 * the per-operand walk inside `calculatedColumnTypeCheck`. Every other
 * column kind exposes the same `field: string` slot. A hidden field in an
 * ordinary list is still read. A field absent from both screens and the
 * order can retain a direct property name until an edit uses it again.
 *
 * Property resolution routes through the shared `propertyExists`
 * helper, which reads the `ValidationContext` augmented case-type
 * list, so this rule's admission set agrees with every other
 * case-list-config rule by construction.
 */

import {
	type BlueprintDoc,
	type CaseListConfig,
	type Column,
	columnFieldText,
	columnPropertyCaseType,
	type Module,
	type PropertyColumn,
	shortColumnDisplay,
	type Uuid,
} from "@/lib/domain";
import { type ValidationError, validationError } from "../../errors";
import { propertyExists, validationContextFor } from "./shared";

/** Earlier renames left unprojected fields untouched. Their saved names
 * can now be absent or belong to another type. Keep their owners for new
 * renames, but require a direct binding only when a screen or order reads
 * one. Links and worker properties have their own binding rules. */
export function dormantDirectProperty(
	config: CaseListConfig,
	column: PropertyColumn,
): boolean {
	return (
		column.via === undefined &&
		column.readFrom === undefined &&
		column.visibleInDetail === false &&
		column.sort === undefined &&
		shortColumnDisplay(config, column) === "absent"
	);
}

export function columnReferences(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
): ValidationError[] {
	const config = mod.caseListConfig;
	if (!config || !mod.caseType) return [];

	const errors: ValidationError[] = [];

	for (let index = 0; index < config.columns.length; index++) {
		const col = config.columns[index];
		// Calculated columns have no `field` — their property references
		// live inside the `expression` AST and the per-operand type
		// checker (`calculatedColumnTypeCheck`) walks them through the
		// same admission set this rule consults.
		// A worker record can carry additional values maintained by its project
		// space. Like a form's worker-record read, an absent property reads blank.
		if (
			col.kind === "calculated" ||
			col.readFrom === "worker-record" ||
			dormantDirectProperty(config, col)
		)
			continue;
		const row = detailColumnRowScope(doc, mod, col);
		if (row && row.kind !== "case") {
			errors.push(
				validationError(
					"CASE_DETAIL_TAB_ROWS_INVALID",
					"module",
					`Choose a value from the tab's rows for "${col.header}".`,
					{ moduleUuid, moduleName: mod.name },
					{ columnUuid: col.uuid },
				),
			);
			continue;
		}
		const { augmentedCaseTypes } = validationContextFor(doc);
		for (const origin of columnCaseScopes(doc, mod, col)) {
			const caseType = columnPropertyCaseType(col, origin, augmentedCaseTypes);
			if (caseType !== undefined && !propertyExists(doc, caseType, col.field))
				errors.push(
					buildUnknownFieldError(mod, moduleUuid, caseType, index, col),
				);
		}
	}

	return errors;
}

/**
 * Renders the `CASE_LIST_COLUMN_UNKNOWN_FIELD` error for a non-calculated
 * column whose `field` does not resolve. Authors locate the offending
 * entry by 1-based index + header so the message reads as a sentence
 * without the editor having to count discriminated-union arms. Takes
 * the resolved `caseType` as a parameter so the type system carries
 * the invariant the entry-point already established (`mod.caseType`
 * present) — no runtime re-check, no defensive throw.
 */
function buildUnknownFieldError(
	mod: Module,
	moduleUuid: Uuid,
	caseType: string,
	index: number,
	col: Exclude<Column, { kind: "calculated" }>,
): ValidationError {
	const reached =
		col.via === undefined
			? ""
			: ` of the case its link "${columnFieldText(col)}" reaches`;
	return validationError(
		"CASE_LIST_COLUMN_UNKNOWN_FIELD",
		"module",
		`Column "${col.header}" (column #${index + 1}) on the case list of module "${mod.name}" points at the case property "${col.field}"${reached}, but no case property by that name is declared on case type "${caseType}", written by any form field's case destination, or part of CommCare's standard set ("case_name", "date_opened", …). Either add "${col.field}" to the "${caseType}" case type's properties, set a form field's case destination to it, or change the column's field to one of those names.`,
		{ moduleUuid, moduleName: mod.name },
		{
			field: col.field,
			columnUuid: col.uuid,
			index: String(index),
			caseType,
		},
	);
}
