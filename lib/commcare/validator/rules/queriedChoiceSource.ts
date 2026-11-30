import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import type { LookupWireNaming } from "../../lookup/naming";
import { choiceBindingProblem, queriedChoicePaths } from "../../queriedChoices";
import { rethrowWorkStop } from "../../workMeter";
import { formEmission } from "../../xform/documentFormEmission";
import type { FormExpressionEmission } from "../../xform/formExpressions";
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
	for (const fieldUuid of formExpressionFacts(doc, formUuid)?.fields.keys() ??
		[]) {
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
			problem = choiceBindingProblem(
				queriedChoicePaths(field.optionsSource, fieldUuid, emission.lower),
				question.toWire(),
			);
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
