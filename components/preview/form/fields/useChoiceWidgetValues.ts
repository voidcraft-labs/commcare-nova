"use client";

import { useRef, useState } from "react";
import type { Platform } from "@/lib/domain/platforms";
import {
	caseChoicePositions,
	choiceWidgetAnswer,
	toggleChoiceWidgetLabel,
} from "@/lib/preview/choiceWidgetAnswer";
import type { LookupChoice } from "@/lib/preview/engine/types";
import { previewPlatformRules } from "@/lib/preview/platform";

/** A widget addresses individual rows. More than one row can save the same
 * text. Core's FormEntryPrompt resolves a held token to the first matching
 * choice when Formplayer refreshes its tree. Android checkboxes keep their
 * individual checked state until the widget is rebuilt, when every matching
 * row is checked (SelectMultiWidget). */
export function useChoiceWidgetValues<T extends LookupChoice>(
	rows: readonly T[],
	saved: string,
	multiple: boolean,
	platform: Platform,
	onChange: (value: string, positions?: readonly number[]) => Promise<boolean>,
	byLabel: boolean,
	casePositions: boolean,
) {
	const { retainCheckedChoiceRows } = previewPlatformRules(platform);
	const update = useRef(0);
	const [android, setAndroid] = useState<{
		readonly keys: ReadonlySet<string>;
		readonly saved: string;
		readonly rows: readonly T[];
	} | null>(null);
	// Ignore a stale check if an answer has changed outside the widget or
	// the query now offers different rows.
	const sameRows =
		android &&
		(rows === android.rows ||
			(rows.length === android.rows.length &&
				rows.every(
					(row, i) =>
						row.key === android.rows[i].key &&
						row.value === android.rows[i].value &&
						row.label === android.rows[i].label,
				)));
	const held =
		android && sameRows && android.saved === saved && retainCheckedChoiceRows
			? android
			: null;
	if (android && !held) setAndroid(null);

	const values = new Set(rows.map((row) => row.value));
	if (values.size === rows.length && !byLabel && !casePositions)
		return {
			options: rows,
			value: saved,
			change: onChange,
			toggleLabel: undefined,
		};

	const answers = saved === "" ? [] : multiple ? saved.split(" ") : [saved];
	const received = new Set(answers);
	// Use an internal token only where a pair of rows would otherwise have
	// the same widget value. Keep real values, including a stale held answer,
	// available without collision in radio, dropdown, search and grid widgets.
	const seen = new Set<string>();
	const reserved = new Set([...values, ...answers]);
	const options = rows.map((row, index) => {
		if (!seen.has(row.value) || row.value === "") {
			seen.add(row.value);
			return row;
		}
		let token = `row-${index}`;
		while (reserved.has(token)) token += "-";
		reserved.add(token);
		return { ...row, value: token };
	});
	const chosenLabels = byLabel && multiple ? new Set<string>() : undefined;
	if (chosenLabels) {
		const unmatched = new Set(received);
		for (const { value, label } of rows)
			if (unmatched.delete(value)) chosenLabels.add(label);
	}
	const restored = options.filter((option, i) => {
		if (held) return held.keys.has(option.key);
		if (chosenLabels)
			return rows[i].value !== "" && chosenLabels.has(option.label);
		const lexical = rows[i].value;
		return (
			received.has(lexical) &&
			((retainCheckedChoiceRows && multiple) || option.value === lexical)
		);
	});
	const value = restored.length
		? restored.map((row) => row.value).join(" ")
		: saved;
	const send = (chosen: readonly LookupChoice[]) => {
		const text = choiceWidgetAnswer(rows, chosen, byLabel);
		const positions =
			casePositions && text !== ""
				? caseChoicePositions(rows, chosen, byLabel)
				: undefined;
		return {
			text,
			applied: positions ? onChange(text, positions) : onChange(text),
		};
	};
	const change = async (widgetValue: string) => {
		const revision = ++update.current;
		const tokens = new Set(
			widgetValue === ""
				? []
				: multiple
					? widgetValue.split(" ")
					: [widgetValue],
		);
		const keys = new Set<string>();
		const chosen: T[] = [];
		for (const [i, option] of options.entries()) {
			if (!tokens.has(option.value)) continue;
			keys.add(option.key);
			chosen.push(rows[i]);
		}
		const { text, applied } = send(chosen);
		const accepted = await applied;
		if (accepted && retainCheckedChoiceRows && update.current === revision)
			setAndroid({ rows, keys, saved: text });
		return accepted;
	};
	const toggleLabel =
		chosenLabels === undefined
			? undefined
			: (row: T) => send(toggleChoiceWidgetLabel(rows, answers, row)).applied;
	return { options, value, change, toggleLabel };
}
