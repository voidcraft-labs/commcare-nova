import { columnCaseScopes } from "@/lib/domain/expression/detailRowScope";
/**
 * Rule: a column kind with a property-type requirement (`date` /
 * `interval` need a date-typed property; `phone` needs a text-shaped
 * one) only renders a property whose EFFECTIVE type satisfies it.
 *
 * The verdict is the shared domain predicate
 * (`lib/domain/columnApplicability.ts::columnKindAcceptsPropertyType`)
 * over the shared effective view — the same pair the builder's
 * kind-replace menu, inline hints, and workspace tab dots consume —
 * so the gate can never approve a column the workspace displays as
 * broken, and the workspace can never flag one the gate accepted.
 *
 * **Unknown passes.** The effective view leaves `data_type` absent
 * when neither a declaration nor the writing fields pin a type, and
 * an unknown type is "no opinion", never an error — CommCare's wire
 * is stringly, so a mistyped display column renders poorly rather
 * than crashing, and refusing to manufacture findings out of missing
 * metadata is what keeps SA-authored apps clean by construction.
 * Unresolvable properties are likewise skipped — existence is
 * `columnReferences`' finding, not a second one here.
 */

import {
	type BlueprintDoc,
	type CasePropertyDataType,
	type Column,
	casePropertyIn,
	columnKindAcceptsPropertyType,
	columnKindPropertyRequirement,
	columnPropertyCaseType,
	type Module,
	type Uuid,
} from "@/lib/domain";
import { reachedPropertyType } from "@/lib/domain/columnRelation";
import { type ValidationError, validationError } from "../../errors";
import { dormantDirectProperty } from "./columnReferences";
import { validationContextFor } from "./shared";

/** Human phrasing per requirement family, for the error sentence. */
const REQUIREMENT_PHRASE: Record<"date-typed" | "text-shaped", string> = {
	"date-typed": "a date or datetime property",
	"text-shaped": "a text-shaped property",
};

export function columnKindPropertyType(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
): ValidationError[] {
	const config = mod.caseListConfig;
	if (!config || !mod.caseType) return [];

	const { augmentedCaseTypes } = validationContextFor(doc);

	const errors: ValidationError[] = [];
	for (let index = 0; index < config.columns.length; index++) {
		const col = config.columns[index];
		if (col.kind === "calculated") continue;
		const requirement = columnKindPropertyRequirement(col.kind);
		if (requirement === null) continue; // universal kinds accept everything
		if (dormantDirectProperty(config, col)) continue;
		// The property is one of the case the column's walk reaches.
		for (const origin of columnCaseScopes(doc, mod, col)) {
			const caseType = columnPropertyCaseType(col, origin, augmentedCaseTypes);
			// A unique destination can have a genuinely undeclared property type.
			// A native walk to alternative destinations needs a common effective type.
			const resolvedType =
				caseType !== undefined
					? casePropertyIn(augmentedCaseTypes, caseType, col.field)?.data_type
					: reachedPropertyType(col, origin, augmentedCaseTypes);
			if (resolvedType === undefined) continue;
			if (columnKindAcceptsPropertyType(col.kind, resolvedType)) continue;
			errors.push(
				buildMismatchError(
					{ ...mod, caseType: caseType ?? origin },
					moduleUuid,
					index,
					col,
					resolvedType,
					requirement,
				),
			);
		}
	}
	return errors;
}

function buildMismatchError(
	mod: Module,
	moduleUuid: Uuid,
	index: number,
	col: Exclude<Column, { kind: "calculated" }>,
	resolvedType: CasePropertyDataType,
	requirement: keyof typeof REQUIREMENT_PHRASE,
): ValidationError {
	const phrase = REQUIREMENT_PHRASE[requirement];
	const columnName = col.header || col.field;
	return validationError(
		"CASE_LIST_COLUMN_KIND_PROPERTY_TYPE_MISMATCH",
		"module",
		`The "${columnName}" column (column #${index + 1}) on the case list of module "${mod.name}" formats the case property "${col.field}" as ${phrase}, but that property's type is "${resolvedType}". Either point the column at ${phrase}, change the column's kind to one that renders "${resolvedType}" values (plain always works), or change the type of the fields that write "${col.field}".`,
		{ moduleUuid, moduleName: mod.name },
		{
			field: col.field,
			columnUuid: col.uuid,
			index: String(index),
			columnKind: col.kind,
			resolvedType,
		},
	);
}
