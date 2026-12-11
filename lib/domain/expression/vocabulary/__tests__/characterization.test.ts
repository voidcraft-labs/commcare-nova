/**
 * The admission characterization: every probe's verdict, in every slot of
 * the fixture documents, equals the one recorded in
 * `baseline.generated.json` by the checker as it stood before the admission
 * table replaced its hand-kept lists. A verdict may move only by a reviewed
 * change to the baseline that names the witnesses for it
 * (`vocabulary/CLAUDE.md`).
 *
 * Run with `NOVA_WRITE_ADMISSION_BASELINE=1` to write the baseline instead.
 * The write refuses to record a probe the baseline admits as refused unless
 * `NOVA_ADMISSION_NARROWS=1` names that narrowing as decided.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { slotContext } from "@/lib/domain/expression/context";
import { SITE_FACTS, SLOT_SITES } from "../sites";
import { admissionSites } from "./admissionFixture";
import { type AdmissionRecord, characterize } from "./admissionProbes";

const BASELINE = join(import.meta.dirname, "..", "baseline.generated.json");

/** Every probe the earlier record admits and the later one refuses. */
function narrowings(
	before: AdmissionRecord,
	after: AdmissionRecord,
): readonly string[] {
	const found: string[] = [];
	for (const [site, verdicts] of Object.entries(before)) {
		const later = new Map<string, string>();
		for (const [verdict, names] of Object.entries(after[site] ?? {}))
			for (const name of names) later.set(name, verdict);
		for (const [verdict, names] of Object.entries(verdicts))
			for (const name of names) {
				const now = later.get(name);
				if (
					verdict.startsWith("ok") &&
					now !== undefined &&
					!now.startsWith("ok")
				)
					found.push(`${site} ${name}: ${now}`);
			}
	}
	return found;
}

describe("expression admission", () => {
	it("has a fixture site for every slot", () => {
		const resolved = new Set(
			admissionSites()
				.filter(
					(site) =>
						slotContext(site.doc, site.ref, site.lookupTypes) !== undefined,
				)
				.map((site) => site.ref.slot),
		);
		expect(
			Object.keys(SLOT_SITES).filter((slot) => !resolved.has(slot as never)),
		).toEqual([]);
	});

	it("names each slot's rule set and HQ search reading as its context does", () => {
		const mismatches = admissionSites().flatMap((site) => {
			const context = slotContext(site.doc, site.ref, site.lookupTypes);
			if (context === undefined) return [];
			const facts = SITE_FACTS[SLOT_SITES[site.ref.slot]];
			const searches = context.profile.targets.has("CS");
			const reads =
				facts.serverSearch === "when-searchable" ||
				(facts.serverSearch === "always") === searches;
			return context.ruleSet === facts.ruleSet && reads
				? []
				: [`${site.family}/${site.ref.slot}`];
		});
		expect(mismatches).toEqual([]);
	});

	it("decides every probe as the baseline recorded", () => {
		const verdicts = characterize();
		const baseline = JSON.parse(
			readFileSync(BASELINE, "utf8"),
		) as AdmissionRecord;
		if (process.env.NOVA_WRITE_ADMISSION_BASELINE === "1") {
			const narrowed = narrowings(baseline, verdicts);
			if (narrowed.length > 0 && process.env.NOVA_ADMISSION_NARROWS !== "1")
				throw new Error(
					`These probes were admitted and would now be refused. Record them only with the decision that narrows them (NOVA_ADMISSION_NARROWS=1):\n${narrowed.join("\n")}`,
				);
			writeFileSync(BASELINE, `${JSON.stringify(verdicts, null, "\t")}\n`);
			return;
		}
		expect(verdicts).toEqual(baseline);
	});
});
