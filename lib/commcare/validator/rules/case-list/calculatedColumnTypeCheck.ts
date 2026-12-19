/** Project semantic findings from this saved slot, preserving its owning validation code. */
import {
	type BlueprintDoc,
	defaultSortBlanks,
	type Module,
	type Uuid,
} from "@/lib/domain";
import {
	checkExpression,
	slotContext,
	walkExpressionNodes,
} from "@/lib/domain/expression";
import {
	columnRunsOnResults,
	detailColumnRowScope,
} from "@/lib/domain/expression/detailRowScope";
import { ordinaryDeviceCaseList } from "@/lib/domain/expression/directHostTextEquality";
import { readsRestoredCaseCount } from "@/lib/domain/expression/ruleSets";
import {
	resolveSearchResultDetailRoute,
	searchResultCalculationCanRun,
} from "@/lib/domain/searchResultDetail";
import { searchResultPlacementCheck } from "@/lib/domain/searchResultPlacements";
import {
	inlineResultPropertyPlacementsSupported,
	inlineResultPropertyReading,
} from "../../../suite/case-list/inlineResultPropertyPlacements";
import { type ValidationError, validationError } from "../../errors";
import {
	checkErrorDetails,
	type LookupTypeIndex,
	semanticCheckErrors,
} from "../../lookupTypeContext";
import { formatPath, publishedNamedTileFields } from "./shared";

export function calculatedColumnTypeCheck(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
	lookupTables?: LookupTypeIndex,
): ValidationError[] {
	const columns = mod.caseListConfig?.columns ?? [];

	const errors: ValidationError[] = [];
	const placementAvailable = searchResultPlacementCheck(doc);
	const named =
		mod.caseListConfig?.tile?.namedSlots &&
		publishedNamedTileFields(doc, moduleUuid);
	let inlineResultPlacements: boolean | undefined;

	for (let index = 0; index < columns.length; index++) {
		const column = columns[index];
		if (column.kind === "id-mapping" || column.kind === "image-map") {
			for (const [rowIndex, row] of column.mapping.entries()) {
				if (!row.when) continue;
				const details = {
					columnUuid: column.uuid,
					slot: `caseListConfig.columns[${index}].mapping[${rowIndex}].when`,
					registrySlot: "case_list_mapping_condition",
					rowIndex: String(rowIndex),
				};
				const location = { moduleUuid, moduleName: mod.name };
				if (
					!row.uuid ||
					(column.kind === "id-mapping" && column.behavior !== "first-match")
				) {
					errors.push(
						validationError(
							"CASE_LIST_MAPPING_CONDITION",
							"module",
							"Choose the first matching rule for this row and give it a stable identity.",
							location,
							details,
						),
					);
					continue;
				}
				const ctx = slotContext(
					doc,
					{
						entity: "module",
						uuid: moduleUuid,
						slot: "case_list_mapping_condition",
						member: { columnUuid: column.uuid, rowUuid: row.uuid },
					},
					lookupTables,
				);
				if (!ctx) continue;
				for (const problem of semanticCheckErrors(
					checkExpression(row.when, ctx),
				))
					errors.push(
						validationError(
							"CASE_LIST_MAPPING_CONDITION",
							"module",
							`Rule ${rowIndex + 1} in "${column.header}" needs a condition for this case. ${problem.message}`,
							location,
							{ ...details, ...checkErrorDetails(problem) },
						),
					);
			}
		}
		if (column.kind !== "calculated") continue;
		if (!placementAvailable(mod, column, named)) {
			const branch = column.searchResultCalculation
				? "searchResultCalculation.expression"
				: "expression";
			errors.push(
				validationError(
					"CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
					"module",
					"A form or case list can show this column without running its Search. You can use a property of the selected case instead.",
					{ moduleUuid, moduleName: mod.name },
					{
						columnUuid: column.uuid,
						slot: `caseListConfig.columns[${index}].${branch}`,
						registrySlot: "case_list_column_expression",
					},
				),
			);
		}
		if (column.inlineResultProperty) {
			inlineResultPlacements ??= inlineResultPropertyPlacementsSupported(
				doc,
				mod,
			);
			if (
				!inlineResultPlacements ||
				inlineResultPropertyReading(doc, mod, column) !== "text"
			)
				errors.push(
					validationError(
						"CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
						"module",
						"This calculation displays a text property in this menu’s Search results. Keep it on the results list or replace the calculation.",
						{ moduleUuid, moduleName: mod.name },
						{
							columnUuid: column.uuid,
							slot: `caseListConfig.columns[${index}].inlineResultProperty`,
						},
					),
				);
		}
		if (
			column.searchResultDetail &&
			!resolveSearchResultDetailRoute(mod, column, column.searchResultDetail)
		) {
			errors.push(
				validationError(
					"CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
					"module",
					"Choose a Text prompt from this menu’s Search, or a Date, Date range, Barcode, or single-choice prompt for a Details-only field. A plain field can show the answer when Search opens before Results.",
					{ moduleUuid, moduleName: mod.name },
					{
						columnUuid: column.uuid,
						slot: `caseListConfig.columns[${index}].searchResultDetail`,
					},
				),
			);
		}
		if (column.searchResultCalculation) {
			const details = {
				columnUuid: column.uuid,
				slot: `caseListConfig.columns[${index}].searchResultCalculation.expression`,
				registrySlot: "case_list_column_expression",
			};
			const location = { moduleUuid, moduleName: mod.name };
			if (!searchResultCalculationCanRun(mod, column))
				errors.push(
					validationError(
						"CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
						"module",
						"This calculation needs Search to open first. You can show it on the results list or the selected case’s Details. If workers can skip Search, you can use a property of the case instead.",
						location,
						details,
					),
				);
			const resultContext = slotContext(
				doc,
				{
					entity: "module",
					uuid: moduleUuid,
					slot: "case_list_column_expression",
					member: { columnUuid: column.uuid, branch: "search-result" },
				},
				lookupTables,
			);
			if (resultContext)
				for (const error of semanticCheckErrors(
					checkExpression(
						column.searchResultCalculation.expression,
						resultContext,
					),
				))
					errors.push(
						validationError(
							"CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
							"module",
							error.message,
							location,
							{ ...details, ...checkErrorDetails(error) },
						),
					);
		}
		let hiddenTextRead = false;
		if (
			column.texts?.length &&
			column.visibleInList === false &&
			!column.notOnList
		)
			walkExpressionNodes(column.expression, (node) => {
				if (node.kind === "case-text") hiddenTextRead = true;
			});
		if (
			(column.texts !== undefined && column.showAs === "formatted-text") ||
			hiddenTextRead
		)
			errors.push(
				validationError(
					"CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
					"module",
					column.showAs === "formatted-text"
						? "Translated calculations display plain text. Choose Plain text to use this wording."
						: "A hidden list calculation cannot read translated wording. Show this field on the list or remove it from Results and keep it on Details.",
					{ moduleUuid, moduleName: mod.name },
					{
						columnUuid: column.uuid,
						slot: `caseListConfig.columns[${index}].texts`,
					},
				),
			);
		const ctx = slotContext(
			doc,
			{
				entity: "module",
				uuid: moduleUuid,
				slot: "case_list_column_expression",
				member: { columnUuid: column.uuid },
			},
			lookupTables,
		);
		if (ctx === undefined) continue;
		const scopes = [ctx];
		const row = detailColumnRowScope(doc, mod, column, lookupTables);
		if (
			row &&
			columnRunsOnResults(mod, column) &&
			(row.kind !== "case" || row.caseType !== mod.caseType)
		) {
			scopes.push({
				...ctx,
				profile: { ...ctx.profile, scope: "case" },
				rows: [{ kind: "case", caseType: mod.caseType, root: "casedb" }],
			});
		}
		if (
			readsRestoredCaseCount(column.expression) &&
			column.searchResultCalculation === undefined &&
			!ordinaryDeviceCaseList(doc, moduleUuid)
		)
			errors.push(
				validationError(
					"CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
					"module",
					"Move this count to a top-level list that reads the worker’s cases.",
					{ moduleUuid, moduleName: mod.name },
					{
						columnUuid: column.uuid,
						slot: `caseListConfig.columns[${index}].expression`,
						registrySlot: "case_list_column_expression",
					},
				),
			);
		const typeErrors = scopes.flatMap((scope) =>
			semanticCheckErrors(checkExpression(column.expression, scope)),
		);
		if (typeErrors.length === 0) continue;

		for (const err of typeErrors) {
			const at = formatPath(err.path);
			const suffix = at ? ` at \`${at}\`` : "";
			errors.push(
				validationError(
					"CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
					"module",
					`Calculated column "${column.header}" (column #${index + 1}, uuid "${column.uuid}") on the case list of module "${mod.name}" has an expression that doesn't type-check${suffix}: ${err.message}. The expression's operand types and the operator's expected types didn't line up. Open the column's expression editor and adjust the operand at that path. Common fixes are pointing the property reference at a different case property whose \`data_type\` matches, swapping the operator for one that admits these operands, or wrapping a literal in the right shape (for example casting a text literal to a number).`,
					{ moduleUuid, moduleName: mod.name },
					{
						index: String(index),
						columnUuid: column.uuid,
						slot: `caseListConfig.columns[${index}].expression`,
						registrySlot: "case_list_column_expression",
						...checkErrorDetails(err),
					},
				),
			);
		}
	}

	for (const [index, rule] of (
		mod.caseListConfig?.calculatedSorts ?? []
	).entries()) {
		// Direction and blank placement can arrive in separate patches. Check
		// the stored shape required by calculatedSortSchema after the whole
		// batch, including when one edit lands over a collaborator's change.
		if (rule.blanks === defaultSortBlanks(rule.direction)) {
			errors.push(
				validationError(
					"CASE_LIST_CALCULATED_SORT_TYPE_ERROR",
					"module",
					`The direction of an order calculation in "${mod.name}" already puts blank values ${rule.blanks}. In Default order, you can choose the direction again, then check Blank values.`,
					{ moduleUuid, moduleName: mod.name },
					{
						sortUuid: rule.uuid,
						shape: "default-blanks",
						slot: `caseListConfig.calculatedSorts[${index}].blanks`,
					},
				),
			);
		}
		const context = slotContext(
			doc,
			{
				entity: "module",
				uuid: moduleUuid,
				slot: "case_list_sort_expression",
				member: { sortUuid: rule.uuid },
			},
			lookupTables,
		);
		if (!context) continue;
		for (const error of semanticCheckErrors(
			checkExpression(rule.expression, context),
		)) {
			errors.push(
				validationError(
					"CASE_LIST_CALCULATED_SORT_TYPE_ERROR",
					"module",
					`The order calculation in "${mod.name}" needs a value for each case. ${error.message}`,
					{ moduleUuid, moduleName: mod.name },
					{
						sortUuid: rule.uuid,
						index: String(index),
						slot: `caseListConfig.calculatedSorts[${index}].expression`,
						registrySlot: "case_list_sort_expression",
						...checkErrorDetails(error),
					},
				),
			);
		}
	}
	return errors;
}
