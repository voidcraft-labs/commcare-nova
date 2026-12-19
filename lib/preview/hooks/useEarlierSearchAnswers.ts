"use client";

import { useMemo } from "react";
import {
	ownRecordValue,
	type SearchInputDef,
	searchChoiceExpressions,
	searchInputScreenExpressions,
	type Uuid,
} from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import type { PreviewSearchEnvironment } from "../engine/searchExpressionEvaluation";

/** A Search press, Clear and the arrival of Results all rebuild the route's
 * answer map and form command. Choices, checks and the device's request
 * guards can all read answers from a completed named Search.
 * A named field reads its own value, while a collection reads the entire
 * record in order, including explicitly blank answers. */
export function useEarlierSearchAnswers(
	environment: PreviewSearchEnvironment,
	inputs: readonly SearchInputDef[],
	keepsAnswers: boolean,
	condition: Expression | undefined,
	includeChoices: boolean,
) {
	const { doc, earlierSearchAnswers, moduleUuid } = environment;
	const filters = doc.modules[moduleUuid]?.caseListConfig?.searchFilters;
	const suppliers = useMemo(() => {
		if (!keepsAnswers) return [];
		const reads = new Map<Uuid, Set<Uuid> | "all">();
		const include = (expression: Expression) => {
			walkExpressionTerms(expression, (ref) => {
				if (
					(ref.kind !== "input" && ref.kind !== "search-field-nodes") ||
					ref.supplier === undefined
				)
					return;
				const fields = reads.get(ref.supplier);
				if (fields === "all") return;
				if (ref.kind === "search-field-nodes") {
					// The whole collection already includes every named read.
					reads.set(ref.supplier, "all");
					return;
				}
				if (fields) fields.add(ref.searchInputUuid);
				else reads.set(ref.supplier, new Set([ref.searchInputUuid]));
			});
		};
		for (const field of inputs) {
			if (
				includeChoices &&
				"options" in field &&
				field.options.kind === "query"
			)
				for (const expression of searchChoiceExpressions(field.options))
					include(expression);
			for (const check of searchInputScreenExpressions(field))
				include(check.predicate);
			if (field.kind === "advanced") include(field.predicate);
		}
		if (condition) include(condition);
		for (const filter of filters ?? [])
			if ("value" in filter) include(filter.value);
		return Array.from(reads, ([supplier, fields]) => {
			if (fields === "all") return { supplier, fields: undefined };
			const source = doc.modules[supplier]?.caseListConfig;
			const names = new Map(
				source?.searchInputs.map((input) => [input.uuid, input.name] as const),
			);
			return { supplier, fields: Array.from(fields, (id) => names.get(id)) };
		});
	}, [doc, inputs, keepsAnswers, condition, filters, includeChoices]);
	const earlierValues = useMemo(
		() =>
			JSON.stringify(
				suppliers.map(({ supplier, fields }) => {
					const answers = earlierSearchAnswers?.get(supplier);
					if (!fields || !answers) return answers;
					// A missing response has no instance. An empty response has
					// no field path. A sibling alone can supply that path.
					return [
						Object.keys(answers).length > 0,
						...fields.map((name) =>
							name === undefined ? undefined : ownRecordValue(answers, name),
						),
					];
				}),
			),
		[earlierSearchAnswers, suppliers],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only the answer values identified above reach the check.
	return useMemo(
		() => (suppliers.length ? earlierSearchAnswers : undefined),
		[suppliers, earlierValues],
	);
}
