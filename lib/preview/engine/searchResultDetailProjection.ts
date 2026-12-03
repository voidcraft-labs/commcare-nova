import type { SearchInputDef } from "@/lib/domain";
import type { searchResultDetailColumns } from "@/lib/domain/searchResultDetail";
import type { Uuid } from "@/lib/domain/uuid";

import { withSearchInputExpressionValues } from "./runtimeBindings";

type Columns = ReturnType<typeof searchResultDetailColumns>;

/** Match the query input instance. An absent or empty prompt has no node,
 * and a menu's default search sends none of its visible prompts. */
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
	const logicalNames = new Map(
		referencedPrompts.map((prompt) => [prompt.uuid, prompt.name]),
	);
	for (const column of columns)
		if ("inputUuid" in column && !logicalNames.has(column.inputUuid))
			logicalNames.set(column.inputUuid, column.inputName);
	return new Map(
		[...referencedInputs].map((uuid) => [
			uuid,
			defaultSearch
				? null
				: submitted.get(logicalNames.get(uuid) ?? "") || null,
		]),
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
