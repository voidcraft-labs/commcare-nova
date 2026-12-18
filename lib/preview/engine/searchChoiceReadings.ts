import { type SearchInputDef, searchChoiceExpressions } from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression/types";
import { walkExpression } from "@/lib/domain/expression/walk";
import { isValidCalendarDate } from "./dateRangeInputValidation";
import {
	type SearchInputValues,
	searchInputInstanceValues,
} from "./runtimeBindings";
import {
	choiceReadingKey,
	isChoiceReading,
	RANGE_DRAFT_PARTS,
	searchDraftKey,
	searchDraftPart,
} from "./searchDraftKeys";

/** Record the choices that read each prompt, in screen order. A query
 * over the whole answer collection can react to any edit. Answers from
 * earlier menus stay fixed for the lifetime of this manager. */
export function managerChoiceDependencies(inputs: readonly SearchInputDef[]) {
	const names = new Map(inputs.map(({ uuid, name }) => [uuid, name]));
	const controls = new Map<string, number>();
	const readers = new Map<string, Set<number>>();
	const sources = new Map<number, Set<string>>();
	const collections = new Set<number>();
	for (const [index, input] of inputs.entries()) {
		if (!("options" in input)) continue;
		if (input.type === "select" || input.type === "checkboxes")
			controls.set(input.name, index);
		const inspect = (expression: Expression) => {
			let usesPosition = false;
			let readsAnswer = false;
			walkExpression(expression, {
				visitExpression(node) {
					if (
						node.kind === "call" &&
						node.fn === "position" &&
						node.args.length
					)
						usesPosition = true;
				},
				visitTerm(term) {
					if (
						term.kind === "search-field-nodes" &&
						term.supplier === undefined
					) {
						collections.add(index);
					}
					if (term.kind !== "input" || term.supplier !== undefined) return;
					const name = names.get(term.searchInputUuid);
					if (name === undefined) return;
					readsAnswer = true;
					const list = readers.get(name) ?? new Set<number>();
					list.add(index);
					readers.set(name, list);
					const keys = sources.get(index) ?? new Set<string>();
					keys.add(name);
					sources.set(index, keys);
				},
			});
			// position(reference) observes the answer's original sibling
			// index. Even an unnamed earlier field can change the choices.
			if (usesPosition && readsAnswer) collections.add(index);
		};
		const { options } = input;
		if (options.kind === "query") {
			for (const expression of searchChoiceExpressions(options))
				inspect(expression);
		} else if (options.kind === "lookup" && options.filter)
			inspect(options.filter);
	}
	const delayed = new Map<string, SearchInputDef>();
	for (const input of inputs) {
		if (input.kind === "address" || "options" in input) continue;
		if (collections.size || readers.has(input.name))
			delayed.set(input.name, input);
	}
	return { controls, readers, collections, sources, delayed };
}

/** Android writes a text or date edit straight to the query manager. The
 * choices still show what they offered at the last picker change. Keep
 * the prior value only for inputs that can affect those choices, and only
 * until a picker refreshes them. The request uses the actual new answers.
 * A missing field and an empty field are distinct. */
export function choiceEditHistory(
	dependencies: ReturnType<typeof managerChoiceDependencies>,
	initial: SearchInputValues,
) {
	const carried = new Set([...initial.keys()].filter(isChoiceReading));
	return (
		before: SearchInputValues,
		updated: Map<string, string>,
		key: string,
	) => {
		if (dependencies.controls.has(key)) {
			for (const name of carried) updated.delete(name);
			carried.clear();
			return;
		}
		const name = searchDraftPart(key)?.name ?? key;
		const input = dependencies.delayed.get(name);
		if (!input) return;
		const reading = choiceReadingKey(name);
		if (before.has(reading)) return;
		const value = managerAnswer(input, before);
		updated.set(reading, value === undefined ? "-" : "=" + value);
		carried.add(reading);
	};
}

/** A date picker exposes two bound keys but its manager has a single value. */
export function managerAnswer(
	input: SearchInputDef,
	answers: SearchInputValues,
) {
	if (input.kind === "hidden" || input.type !== "date-range")
		return answers.get(input.name);
	const bounds = new Map<string, string>();
	for (const part of RANGE_DRAFT_PARTS) {
		const key = searchDraftKey(input.name, part);
		const value = answers.get(key);
		if (value !== undefined) bounds.set(key, value);
	}
	return searchInputInstanceValues([input], bounds, {
		searchAnswerSource: "manager",
	}).get(input.name);
}

/** Only an editable source can have changed since the last refresh.
 * Rebuild every choice from its real table, cases or worker data, never
 * from a supplied option list. Unknown keys and invalid readings cannot
 * reproduce a submitted claim. */
export function restoreChoiceReadings(
	inputs: readonly SearchInputDef[],
	submitted: SearchInputValues,
	opening: SearchInputValues,
	completed: Map<string, string>,
) {
	if (![...submitted.keys()].some(isChoiceReading)) return;
	for (const input of managerChoiceDependencies(inputs).delayed.values()) {
		const key = choiceReadingKey(input.name);
		const prior = submitted.get(key);
		if (prior === undefined || (prior !== "-" && !prior.startsWith("=")))
			continue;
		// A text edit that clears the widget removes the node. Only an
		// empty opening answer can have supplied an empty node.
		if (prior === "=" && managerAnswer(input, opening) !== "") continue;
		if (
			input.kind !== "hidden" &&
			input.type === "date-range" &&
			prior !== "-"
		) {
			const raw = prior.slice(1);
			const days = /^__range__(\d{4}-\d{2}-\d{2})__(\d{4}-\d{2}-\d{2})$/.exec(
				raw,
			);
			if (
				raw !== managerAnswer(input, opening) &&
				(!days ||
					!isValidCalendarDate(days[1]) ||
					!isValidCalendarDate(days[2]) ||
					days[1] > days[2])
			)
				continue;
		}
		completed.set(key, prior);
	}
}
