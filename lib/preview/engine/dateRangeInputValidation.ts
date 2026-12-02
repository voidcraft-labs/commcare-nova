import { searchDraftKey } from "./searchDraftKeys";
import {
	DATE_RANGE_CONFIGURATION_MESSAGE,
	DATE_RANGE_INVALID_MESSAGE,
	DATE_RANGE_ORDER_MESSAGE,
	DATE_RANGE_PAIR_REQUIRED_MESSAGE,
	type SearchInputDef,
	simpleSearchInputHasCoherentRangeWidget,
} from "@/lib/domain";
import { isValidCalendarDate } from "@/lib/domain/calendarDate";

export {
	DATE_RANGE_CONFIGURATION_MESSAGE,
	DATE_RANGE_INVALID_MESSAGE,
	DATE_RANGE_ORDER_MESSAGE,
	DATE_RANGE_PAIR_REQUIRED_MESSAGE,
} from "@/lib/domain";
export {
	ISO_DATE_PATTERN,
	isValidCalendarDate,
} from "@/lib/domain/calendarDate";

export type SearchInputValuesLike = ReadonlyMap<string, string>;

type RawRangeCriterion =
	| { kind: "bad-range" }
	| { kind: "range"; from: string; to: string; missing: boolean }
	| { kind: "text"; values: string[]; missing: boolean };

/** The answers Core sends after Java's split, and HQ’s SearchCriteria
 * classification before it chooses a property, missing-value or range filter. */
export function rawRangeCriterion(starting: string): RawRangeCriterion {
	const answers = starting.split("#,#");
	if (starting !== "") while (answers.at(-1) === "") answers.pop();
	const missing = answers.includes("");
	const values = answers.filter((answer) => answer !== "");
	if (!values.some((value) => value.startsWith("__range__")))
		return { kind: "text", values, missing };
	const match = /^__range__(\d{4}-\d{2}-\d{2})__(\d{4}-\d{2}-\d{2})$/.exec(
		values[0],
	);
	if (
		values.length !== 1 ||
		answers.length > 2 ||
		!match ||
		!isValidCalendarDate(match[1]) ||
		!isValidCalendarDate(match[2])
	)
		return { kind: "bad-range" };
	return { kind: "range", from: match[1], to: match[2], missing };
}

/**
 * Errors that must block a search submission before Preview or CommCare runs.
 *
 * CommCare serializes a daterange as one indivisible
 * `__range__<start>__<end>` answer. Core and HQ reject any shape without both
 * dates, so Nova may preserve a partial pair as an editable draft but must not
 * execute it. The independent Nova pickers can also create a reversed range;
 * catching that here gives the worker a useful correction instead of an empty
 * result whose cause is invisible.
 */
export function dateRangeInputErrors(
	searchInputs: readonly SearchInputDef[],
	values: SearchInputValuesLike,
): ReadonlyMap<string, string> {
	const errors = new Map<string, string>();
	for (const input of searchInputs) {
		if (
			input.kind === "simple" &&
			!simpleSearchInputHasCoherentRangeWidget(input)
		) {
			errors.set(input.name, DATE_RANGE_CONFIGURATION_MESSAGE);
			continue;
		}
		if (input.kind === "hidden" || input.type !== "date-range") continue;
		const lower = values.get(searchDraftKey(input.name, "from"))?.trim() ?? "";
		const upper = values.get(searchDraftKey(input.name, "to"))?.trim() ?? "";
		const starting = values.get(searchDraftKey(input.name, "starting"));
		if (
			starting !== undefined &&
			(!("default" in input) ||
				input.default === undefined ||
				(input.kind === "simple" &&
					lower === "" &&
					upper === "" &&
					rawRangeCriterion(starting).kind === "bad-range"))
		) {
			errors.set(input.name, DATE_RANGE_INVALID_MESSAGE);
			continue;
		}
		if (lower === "" && upper === "") continue;
		if (lower === "" || upper === "") {
			errors.set(input.name, DATE_RANGE_PAIR_REQUIRED_MESSAGE);
			continue;
		}
		if (!isValidCalendarDate(lower) || !isValidCalendarDate(upper)) {
			errors.set(input.name, DATE_RANGE_INVALID_MESSAGE);
			continue;
		}
		// ISO calendar dates sort chronologically by code point.
		if (lower > upper && starting === undefined)
			errors.set(input.name, DATE_RANGE_ORDER_MESSAGE);
	}
	return errors;
}

/** Typed boundary for server-side callers that bypass the form. */
export class SearchInputValuesError extends Error {
	readonly errors: ReadonlyMap<string, string>;

	constructor(errors: ReadonlyMap<string, string>) {
		const first = errors.values().next().value;
		super(
			typeof first === "string"
				? first
				: "Correct the search values and try again",
		);
		this.name = "SearchInputValuesError";
		this.errors = errors;
	}
}
