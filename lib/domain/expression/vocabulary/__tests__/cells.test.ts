/**
 * The admission record (`admission.generated.json`) equals what the table
 * derives, every CommCare refusal names a surface key that exists, and the
 * Nova refusals only shrink: a cell may leave the record's Nova refusals,
 * never join them.
 *
 * Run with `NOVA_WRITE_ADMISSION=1` to rewrite the record once a reviewed
 * change moves a cell (`vocabulary/CLAUDE.md`).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SLOT_ENTRIES } from "@/lib/commcare/reader/expressions/findings";
import surface from "@/lib/commcare/surface/surface.json";
import {
	type AdmissionDocument,
	admissionDocument,
	novaRefusals,
} from "../admission";
import { CALL_READINGS, type Cell } from "../cells";
import { CALL_FUNCTIONS } from "../names.generated";

const RECORD = join(import.meta.dirname, "..", "admission.generated.json");
const derived = admissionDocument(Object.keys(SLOT_ENTRIES));

function cells(document: AdmissionDocument): Cell[] {
	return [
		...Object.values(document.calls).flatMap((row) => Object.values(row)),
		...Object.values(document.arms).flatMap((row) => Object.values(row)),
	];
}

describe("the admission cells", () => {
	it("decide every stored call at every reading", () => {
		for (const reading of CALL_READINGS)
			expect(Object.keys(derived.calls[reading]).sort()).toEqual(
				[...CALL_FUNCTIONS].sort(),
			);
	});

	it("name a surface key for every CommCare refusal", () => {
		const keys = new Set(Object.keys(surface.items));
		const missing = cells(derived).flatMap((cell) =>
			cell.verdict === "refused" &&
			cell.owner === "commcare" &&
			!keys.has(cell.evidence)
				? [cell.evidence]
				: [],
		);
		expect(missing).toEqual([]);
	});

	it("match the committed admission record, whose Nova refusals only shrink", () => {
		if (process.env.NOVA_WRITE_ADMISSION === "1") {
			writeFileSync(RECORD, `${JSON.stringify(derived, null, "\t")}\n`);
			return;
		}
		const recorded = JSON.parse(
			readFileSync(RECORD, "utf8"),
		) as AdmissionDocument;
		const allowed = novaRefusals(recorded);
		expect(
			[...novaRefusals(derived)].filter((refusal) => !allowed.has(refusal)),
		).toEqual([]);
		expect(derived).toEqual(recorded);
	});
});
