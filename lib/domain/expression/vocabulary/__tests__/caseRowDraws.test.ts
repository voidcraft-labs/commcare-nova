/**
 * The wire prints the values ahead of a node-set a `coalesce` hands to `sum`
 * twice, in the empty-rows guard and in the call
 * (`emptyRows.ts::guardNodeSetConsumer`, which only `sum` reaches), and a
 * device draws a value there at each print. The case store reads such a value
 * once, which is right only while no slot the case store evaluates holds a
 * draw and `sum` together. The plausible failure: a cell that holds `sum`
 * where `random()` or `uuid()` stands, by a new call reading or a new site,
 * leaving the store and a device to disagree with no test to say so.
 */
import { describe, expect, it } from "vitest";
import { callPlaces } from "../admission";
import { siteCallCell } from "../cells";
import { type ExpressionSite, SITE_FACTS, slotSite } from "../sites";

describe("draws and sum in record rules", () => {
	it("keeps sum out of every slot where the case store draws", () => {
		const drawing: string[] = [];
		for (const site of Object.keys(SITE_FACTS) as ExpressionSite[])
			for (const place of callPlaces(site)) {
				// Form logic and Search prompts run the printed XPath in Preview,
				// even when the prompt reads restored cases. The case store
				// still computes a Search menu's independent sort.
				if (
					place.facts.ruleSet !== "record" ||
					SITE_FACTS[site].devicePrompt ||
					(place.facts.serverSearch && site !== "detail-order")
				)
					continue;
				const draws = ["random", "uuid"].some(
					(fn) => siteCallCell(fn, site, place.facts).verdict === "held",
				);
				if (!draws) continue;
				drawing.push(`${site} ${place.name}`);
				for (const facts of [
					place.facts,
					{ ...place.facts, shape: "search-result-sequence" as const },
				])
					expect(
						siteCallCell("sum", site, facts).verdict,
						`${site} ${place.name}`,
					).toBe("refused");
			}
		// The list filter and the calculated sort hold both draws.
		expect(drawing.some((key) => key.startsWith("detail-node-test"))).toBe(
			true,
		);
		expect(drawing.some((key) => key.startsWith("detail-order"))).toBe(true);
	});

	it("allows both in Search required conditions and validation", () => {
		for (const slot of [
			"search_input_required_when",
			"search_input_validation_rule",
		] as const) {
			const site = slotSite(slot);
			expect(SITE_FACTS[site].devicePrompt, slot).toBe(true);
			for (const place of callPlaces(site))
				for (const fn of ["random", "uuid", "sum"])
					expect(
						siteCallCell(fn, site, place.facts).verdict,
						`${slot} ${place.name} ${fn}`,
					).toBe("held");
		}
	});
});
