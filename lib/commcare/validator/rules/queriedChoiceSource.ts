import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { moduleExpressionContexts } from "../../expressionContext";
import type { LookupWireNaming } from "../../lookup/naming";
import { recognizedChoiceRef } from "../../lookup/readPath";
import {
	choiceBindingProblem,
	conflictingChoiceRepeatPaths,
	namedMainChoicePath,
	queriedChoicePaths,
	searchChoiceBindingProblem,
	searchChoicePaths,
} from "../../queriedChoices";
import { rethrowWorkStop } from "../../workMeter";
import { formEmission } from "../../xform/documentFormEmission";
import type { FormExpressionEmission } from "../../xform/formExpressions";
import { toWire } from "../../xpath/wire/fromExpression";
import { serializeWire } from "../../xpath/wire/serialize";
import { type ValidationError, validationError } from "../errors";

/** Checks the paths CommCare will bind before an edit can commit. */
export function validateQueriedChoiceSources(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleUuid: Uuid,
	naming: () => LookupWireNaming,
): ValidationError[] {
	let emission: FormExpressionEmission | undefined;
	const errors: ValidationError[] = [];
	const fields = formExpressionFacts(doc, formUuid)?.fields;
	if (!fields) return errors;
	let conflictingPaths: ReadonlySet<string> | undefined;
	for (const fieldUuid of fields.keys()) {
		const field = doc.fields[fieldUuid];
		if (
			(field?.kind !== "single_select" && field?.kind !== "multi_select") ||
			field.optionsSource.kind !== "query"
		)
			continue;
		let problem: string | undefined;
		try {
			emission ??= formEmission(doc, formUuid, naming()).emission;
			const question = emission.projection.path({
				kind: "field",
				uuid: fieldUuid,
			});
			if (!question)
				throw new Error("The choice question has no path in its form.");
			const paths = queriedChoicePaths(
				field.optionsSource,
				fieldUuid,
				emission.lower,
			);
			problem = choiceBindingProblem(paths, question.toWire());
			const mainSource = namedMainChoicePath(paths.rows, question.toWire());
			if (!problem && mainSource !== undefined) {
				const { projection } = emission;
				conflictingPaths ??= conflictingChoiceRepeatPaths(
					Array.from(fields.keys()).flatMap((uuid) => {
						const field = doc.fields[uuid];
						const path = projection.path({ kind: "field", uuid });
						return !field || field.kind === "hidden" || !path
							? []
							: [
									{
										path: path.segments().map((step) => step.name),
										repeat: field.kind === "repeat",
									},
								];
					}),
				);
				if (conflictingPaths.has(mainSource))
					problem =
						"CommCare treats this choice source as a repeat. Choose a row below the form root and put its visible questions in a matching repeat.";
			}
			if (!problem && field.optionsSource.rows.kind === "table-rows") {
				const table = naming().maybeTableFor(field.optionsSource.rows.tableId);
				if (table) {
					const { rowLabel, rowValue, rowSort } = field.optionsSource;
					for (const [part, expression, projection] of [
						["label", rowLabel, paths.label],
						["value", rowValue, paths.value],
						["sort", rowSort, paths.sort],
					] as const) {
						if (expression?.kind !== "filtered-nodes" || !projection) continue;
						const ref = serializeWire(projection, {
							target: "xform",
							constraint: false,
						}).text;
						if (
							!recognizedChoiceRef(ref, {
								column: (name) =>
									table.columns.find((c) => c.wireName === name)?.id,
								attribute: (name) =>
									table.attributes?.find((a) => a.wireName === name)?.id,
							})
						) {
							problem = `CommCare HQ's form editor cannot find the choice ${part} in this table.`;
							break;
						}
					}
				}
			}
		} catch (error) {
			rethrowWorkStop(error);
			if (!(error instanceof Error)) throw error;
			problem = error.message;
		}
		if (problem)
			errors.push(
				validationError(
					"QUERY_CHOICE_BINDING_INVALID",
					"field",
					problem,
					{
						moduleUuid,
						formUuid,
						fieldUuid,
						fieldId: field.id,
						field: "optionsSource",
					},
					{ guidance: problem },
				),
			);
	}
	return errors;
}

/** A Search choice must bind in Core before it can be edited or published. */
export function validateQueriedSearchChoiceSources(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	naming: () => LookupWireNaming,
): ValidationError[] {
	const mod = doc.modules[moduleUuid];
	const errors: ValidationError[] = [];
	for (const [index, input] of (
		mod.caseListConfig?.searchInputs ?? []
	).entries()) {
		if (!("options" in input) || input.options.kind !== "query") continue;
		let problem: string | undefined;
		try {
			const lookup = naming();
			const types = moduleExpressionContexts(doc, moduleUuid, lookup);
			const paths = searchChoicePaths(input.options, (expression, slot) =>
				toWire(expression, {
					target: "suite",
					types: types({ slot, member: { searchInputUuid: input.uuid } }),
					bindings: { lookup: { naming: lookup, instanceScope: "suite" } },
				}),
			);
			problem = searchChoiceBindingProblem(paths);
		} catch (error) {
			rethrowWorkStop(error);
			if (!(error instanceof Error)) throw error;
			problem = error.message;
		}
		if (problem)
			errors.push(
				validationError(
					"CASE_LIST_SEARCH_INPUT_OPTIONS_FILTER_SCOPE",
					"module",
					problem,
					{
						moduleUuid,
						moduleName: mod.name,
						field: `caseListConfig.searchInputs[${index}].options`,
					},
					{
						inputUuid: input.uuid,
						inputName: input.name,
						index: String(index),
					},
				),
			);
	}
	return errors;
}
