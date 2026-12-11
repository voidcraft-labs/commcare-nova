import type { LookupChoice } from "./engine/types";

/** Encode a worker's selection against the choices currently offered. The
 * field's stored answer and any preloads continue to use their own codes. */
export function choiceWidgetAnswer(
	rows: readonly LookupChoice[],
	chosen: readonly LookupChoice[],
	byLabel: boolean,
): string {
	if (!byLabel) return chosen.map(({ value }) => value).join(" ");
	const firstByLabel = new Map<string, string>();
	for (const { label, value } of rows)
		if (!firstByLabel.has(label)) firstByLabel.set(label, value);
	return chosen.map(({ label }) => firstByLabel.get(label) ?? "").join(" ");
}

/** Web Apps checkboxes keep the checked labels in click order. Two checkboxes
 * with the same label read and toggle the same mark. A dropdown instead
 * enumerates its selected option elements, so it can send a label twice. */
export function toggleChoiceWidgetLabel(
	rows: readonly LookupChoice[],
	saved: readonly string[],
	toggled: LookupChoice,
): string {
	const firstByValue = new Map<string, LookupChoice>();
	for (const row of rows)
		if (!firstByValue.has(row.value)) firstByValue.set(row.value, row);
	const chosen = saved.flatMap((value) => firstByValue.get(value) ?? []);
	const existing = chosen.findIndex(({ label }) => label === toggled.label);
	if (existing < 0) chosen.push(toggled);
	else chosen.splice(existing, 1);
	return choiceWidgetAnswer(rows, chosen, true);
}
