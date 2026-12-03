import type { SearchInputDef } from "@/lib/domain";
import type { searchResultDetailColumns } from "@/lib/domain/searchResultDetail";
import type { Uuid } from "@/lib/domain/uuid";

import {
	searchesForBlank,
	withSearchInputExpressionValues,
} from "./runtimeBindings";

type Columns = ReturnType<typeof searchResultDetailColumns>;

/** Match the query input instance. An untouched empty draft has no node.
 * Asking for blank submits one empty node, which still counts as an answer. */
export function submittedSearchResultDetailAnswers(
	columns: Columns,
	values: ReadonlyMap<string, string>,
	defaultSearch: boolean,
	searchInputs: readonly SearchInputDef[] = [],
	encoding?: "tool",
): ReadonlyMap<Uuid, string | null> {
	const referencedInputs = new Set(columns.flatMap(columnInputs));
	const referencedPrompts = searchInputs.filter(
		(input) =>
			(input.kind === "simple" || input.kind === "advanced") &&
			referencedInputs.has(input.uuid),
	);
	const submitted =
		referencedPrompts.length > 0 && !defaultSearch
			? withSearchInputExpressionValues(searchInputs, values, encoding)
			: values;
	const prompts = new Map(
		referencedPrompts.map((prompt) => [prompt.uuid, prompt]),
	);
	const earlierNames = new Map(
		columns.flatMap((column) =>
			"inputUuid" in column
				? [[column.inputUuid, column.inputName] as const]
				: [],
		),
	);
	return new Map(
		[...referencedInputs].map((uuid) => {
			if (defaultSearch) return [uuid, null];
			const prompt = prompts.get(uuid);
			const value = submitted.get(prompt?.name ?? earlierNames.get(uuid) ?? "");
			const explicitlyBlank =
				prompt !== undefined && searchesForBlank(prompt, submitted);
			return [uuid, value || (explicitlyBlank ? "" : null)];
		}),
	);
}

function columnInputs(column: Columns[number]): readonly Uuid[] {
	return "inputUuids" in column
		? column.inputUuids
		: "inputUuid" in column
			? [column.inputUuid]
			: [];
}

export function hasSubmittedSearchResultAnswers(
	columns: Columns,
	answers: ReadonlyMap<Uuid, string | null>,
) {
	return columns.every((column) =>
		columnInputs(column).every((uuid) => answers.has(uuid)),
	);
}

/** Keep missing prompt authority separate from an offered but absent answer. */
export function searchResultDetailProjection(
	columns: Columns,
	answers: ReadonlyMap<Uuid, string | null>,
): Record<string, string> | undefined {
	if (
		columns.length === 0 ||
		!hasSubmittedSearchResultAnswers(columns, answers)
	)
		return;
	return Object.fromEntries(
		columns.flatMap((column) => {
			if ("text" in column) return [[column.columnUuid, column.text]];
			if ("inputUuid" in column)
				return [
					[
						column.columnUuid,
						column.prefix +
							(answers.get(column.inputUuid) ?? "") +
							column.suffix,
					],
				];
			return [];
		}),
	);
}
