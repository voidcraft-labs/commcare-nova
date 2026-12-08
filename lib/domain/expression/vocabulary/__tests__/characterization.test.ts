/**
 * The admission characterization: every probe's verdict, in every registered
 * slot of the fixture documents, equals the one recorded in
 * `baseline.generated.json` before the admission table replaced the checker's
 * hand-kept lists. A cell may move only by a reviewed change to the baseline
 * that names the witnesses for it (`vocabulary/CLAUDE.md`).
 *
 * Run with `NOVA_WRITE_ADMISSION_BASELINE=1` to write the baseline instead.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SLOT_ENTRIES } from "@/lib/commcare/reader/expressions/findings";
import { slotContext } from "@/lib/domain/expression/context";
import { admissionSites } from "./admissionFixture";
import { type AdmissionRecord, characterize } from "./admissionProbes";

const BASELINE = join(import.meta.dirname, "..", "baseline.generated.json");

describe("expression admission", () => {
	it("has a fixture site for every registered slot", () => {
		const resolved = new Set(
			admissionSites()
				.filter(
					(site) =>
						slotContext(site.doc, site.ref, site.lookupTypes) !== undefined,
				)
				.map((site) => site.ref.slot),
		);
		expect(
			Object.keys(SLOT_ENTRIES).filter((slot) => !resolved.has(slot as never)),
		).toEqual([]);
	});

	it("decides every probe as the baseline recorded", () => {
		const verdicts = characterize();
		if (process.env.NOVA_WRITE_ADMISSION_BASELINE === "1") {
			writeFileSync(BASELINE, `${JSON.stringify(verdicts, null, "\t")}\n`);
			return;
		}
		const baseline = JSON.parse(
			readFileSync(BASELINE, "utf8"),
		) as AdmissionRecord;
		expect(verdicts).toEqual(baseline);
	});
});
