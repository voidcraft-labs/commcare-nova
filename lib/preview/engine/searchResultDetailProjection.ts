import type { CalculatedValue } from "@/lib/case-store/store";
import type { SearchInputDef } from "@/lib/domain";
import type { searchResultDetailColumns } from "@/lib/domain/searchResultDetail";
import type { Uuid } from "@/lib/domain/uuid";

type Columns = ReturnType<typeof searchResultDetailColumns>;

export type RetainedSearchCalculation = {
	readonly columnUuid: Uuid;
	readonly value: CalculatedValue;
	readonly date?: true;
};

export function retainSearchCalculation(
	columnUuid: Uuid,
	value: CalculatedValue,
): RetainedSearchCalculation {
	return value instanceof Date
		? { columnUuid, value: value.toISOString(), date: true }
		: { columnUuid, value };
}

export function restoreSearchCalculation({
	columnUuid,
	value,
	date,
}: RetainedSearchCalculation): {
	readonly columnUuid: Uuid;
	readonly value: CalculatedValue;
} {
	return {
		columnUuid,
		value: date && typeof value === "string" ? new Date(value) : value,
	};
}

/** Read the already projected instance. A present blank must stay distinct
 * from a missing answer when the worker opens these Results later. */
export function submittedSearchResultDetailAnswers(
	columns: Columns,
	submitted: ReadonlyMap<string, string>,
	searchInputs: readonly SearchInputDef[] = [],
): ReadonlyMap<Uuid, string | null> {
	const referencedInputs = new Set(columns.flatMap(columnInputs));
	if (!referencedInputs.size) return new Map();
	const referencedPrompts = searchInputs.filter((input) =>
		referencedInputs.has(input.uuid),
	);
	const prompts = new Map(
		referencedPrompts.map((prompt) => [prompt.uuid, prompt]),
	);
	const earlierNames = new Map(
		columns.flatMap((column) =>
			"inputName" in column && column.inputUuid !== undefined
				? [[column.inputUuid, column.inputName] as const]
				: [],
		),
	);
	return new Map(
		[...referencedInputs].map((uuid) => {
			const name = prompts.get(uuid)?.name ?? earlierNames.get(uuid) ?? "";
			return [uuid, submitted.get(name) ?? null];
		}),
	);
}

function columnInputs(column: Columns[number]): readonly Uuid[] {
	return "inputUuids" in column
		? column.inputUuids
		: "inputName" in column && column.inputUuid !== undefined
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
			if ("inputName" in column)
				return [
					[
						column.columnUuid,
						column.prefix +
							(column.inputUuid === undefined
								? ""
								: (answers.get(column.inputUuid) ?? "")) +
							column.suffix,
					],
				];
			return [];
		}),
	);
}
