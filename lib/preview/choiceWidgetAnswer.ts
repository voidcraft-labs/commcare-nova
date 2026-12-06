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
	return Array.from(
		new Set(chosen.map(({ label }) => label)),
		(label) => firstByLabel.get(label) ?? "",
	).join(" ");
}
