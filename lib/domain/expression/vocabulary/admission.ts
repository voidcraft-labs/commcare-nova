/**
 * The admission record: every cell the table decides, in one document
 * (`admission.generated.json`), so a review sees each moved cell as a diff
 * and `__tests__/cells.test.ts` can hold the Nova refusals to shrink only.
 */
import {
	type Cell,
	callMatrix,
	conditionalConditionCell,
	hereCell,
	patternCell,
} from "./cells";

export interface AdmissionDocument {
	readonly calls: ReturnType<typeof callMatrix>;
	/** The gated arms, by slot. */
	readonly arms: Readonly<
		Record<
			string,
			{
				readonly here: Cell;
				readonly "matches-pattern": Cell;
				readonly "conditional-condition": Cell;
			}
		>
	>;
}

export function admissionDocument(slots: readonly string[]): AdmissionDocument {
	return {
		calls: callMatrix(),
		arms: Object.fromEntries(
			[...slots].sort().map((slot) => [
				slot,
				{
					here: hereCell(slot),
					"matches-pattern": patternCell(slot),
					"conditional-condition": conditionalConditionCell(slot, false),
				},
			]),
		),
	};
}

/** Every Nova refusal in a document, as `reading|subject|rule`. */
export function novaRefusals(document: AdmissionDocument): Set<string> {
	const refusals = new Set<string>();
	const add = (reading: string, subject: string, cell: Cell) => {
		if (cell.verdict === "refused" && cell.owner === "nova")
			refusals.add(`${reading}|${subject}|${cell.rule}`);
	};
	for (const [reading, cells] of Object.entries(document.calls))
		for (const [fn, cell] of Object.entries(cells)) add(reading, fn, cell);
	for (const [slot, cells] of Object.entries(document.arms))
		for (const [arm, cell] of Object.entries(cells)) add(slot, arm, cell);
	return refusals;
}
