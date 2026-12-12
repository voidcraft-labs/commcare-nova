import type { MultiSelectField, SingleSelectField } from "@/lib/domain";
import { isDeviceCaseOptionsSource } from "@/lib/domain/fields";
import type { LookupChoice } from "./engine/types";

/** Only case-backed lists can change as the form reads missing case children. */
export function usesWebCaseChoices(
	source:
		| SingleSelectField["optionsSource"]
		| MultiSelectField["optionsSource"],
): boolean {
	if (isDeviceCaseOptionsSource(source)) return true;
	if (source.kind !== "query") return false;
	let rows = source.rows;
	while (rows.kind === "filtered-nodes") rows = rows.of;
	return rows.kind === "cases" && rows.source === "casedb";
}

/** In a label-bound widget, every repeated label submits its first row. */
function submittedRows(
	rows: readonly LookupChoice[],
	chosen: readonly LookupChoice[],
	byLabel: boolean,
) {
	if (!byLabel) return chosen;
	const firstByLabel = new Map<string, LookupChoice>();
	for (const row of rows)
		if (!firstByLabel.has(row.label)) firstByLabel.set(row.label, row);
	return chosen.map((row) => firstByLabel.get(row.label));
}

/** Encode a worker's selection against the choices currently offered. The
 * field's stored answer and any preloads continue to use their own codes. */
export function choiceWidgetAnswer(
	rows: readonly LookupChoice[],
	chosen: readonly LookupChoice[],
	byLabel: boolean,
): string {
	return submittedRows(rows, chosen, byLabel)
		.map((row) => row?.value ?? "")
		.join(" ");
}

/** Web Apps sends positions from the list the worker saw. Even a unique
 * code can move while an earlier answer is still being processed. */
export function caseChoicePositions(
	rows: readonly LookupChoice[],
	chosen: readonly LookupChoice[],
	byLabel: boolean,
): number[] | undefined {
	const submitted = submittedRows(rows, chosen, byLabel);
	const index = new Map<LookupChoice, number>();
	for (const [i, row] of rows.entries()) index.set(row, i);
	const positions: number[] = [];
	for (const row of submitted) {
		if (!row) return;
		const i = index.get(row);
		if (i === undefined) return;
		positions.push(i);
	}
	return positions;
}

/** Web Apps checkboxes keep the checked labels in click order. Two checkboxes
 * with the same label read and toggle the same mark. A dropdown instead
 * enumerates its selected option elements, so it can send a label twice. */
export function toggleChoiceWidgetLabel(
	rows: readonly LookupChoice[],
	saved: readonly string[],
	toggled: LookupChoice,
): LookupChoice[] {
	const firstByValue = new Map<string, LookupChoice>();
	for (const row of rows)
		if (!firstByValue.has(row.value)) firstByValue.set(row.value, row);
	const chosen = saved.flatMap((value) => firstByValue.get(value) ?? []);
	const existing = chosen.findIndex(({ label }) => label === toggled.label);
	if (existing < 0) chosen.push(toggled);
	else chosen.splice(existing, 1);
	return chosen;
}
