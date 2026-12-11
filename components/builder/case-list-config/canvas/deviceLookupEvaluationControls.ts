// components/builder/case-list-config/canvas/deviceLookupEvaluationControls.ts
//
// The Android lookup editor's hold on the evaluation controls an app brought
// in from CommCare HQ saved between its values (`evaluationControls`). A
// stored control sits before a value by position; while the values are
// edited, the draft keeps it before the same value by identity, so removing
// or adding a value leaves each control where HQ's app held it. Core reads
// only the last control's value (`Callout.java::forceXpathParsing` reads
// one Hashtable entry), so the positions are what HQ's app keeps, not what
// the device runs.

import type { CaseListDeviceLookup } from "@/lib/domain";

type EvaluationControl = NonNullable<
	CaseListDeviceLookup["evaluationControls"]
>[number];

/** A control in the draft: its value, and the values it was saved before,
 *  in order. None means it was saved after every value. */
export interface HeldEvaluationControl {
	readonly value: string;
	readonly precedes: readonly string[];
}

/** Each stored control, held before the draft rows it was saved before. */
export function holdEvaluationControls(
	controls: readonly EvaluationControl[],
	rowIds: readonly string[],
): HeldEvaluationControl[] {
	return controls.map(({ before, value }) => ({
		value,
		precedes: rowIds.slice(before),
	}));
}

/** Each held control's position among the draft's rows as they stand: before
 *  the first row it preceded that is still there, else after every row. */
export function placeEvaluationControls(
	held: readonly HeldEvaluationControl[],
	rowIds: readonly string[],
): EvaluationControl[] {
	return held.map(({ value, precedes }) => {
		const kept = precedes.find((id) => rowIds.includes(id));
		return {
			before: kept === undefined ? rowIds.length : rowIds.indexOf(kept),
			value,
		};
	});
}
