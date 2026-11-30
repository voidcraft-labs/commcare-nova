import { splitMultiSelectSearchAnswer } from "@/lib/domain";
import type { LookupChoice } from "@/lib/preview/engine/types";

/** Android checks every row whose value occurs in the saved answer
 * (QueryRequestUiController.calculateItemChoices). On Web Apps each
 * projected value already has a single row. */
export function choiceKeysForAnswer(
	answer: string,
	choices: readonly LookupChoice[] | undefined,
): ReadonlySet<string> {
	const tokens = new Set(splitMultiSelectSearchAnswer(answer));
	return new Set(
		choices
			?.filter((choice) => tokens.has(choice.value))
			.map((choice) => choice.key),
	);
}
