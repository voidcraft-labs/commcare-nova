/**
 * The table of what produces each string CommCare HQ generates.
 *
 * Contract: every generated pattern of the surface (`app-string-id:` items)
 * has exactly one row, and no row names a pattern the surface lacks, so a new
 * HQ producer fails here until it is placed; a `feature` row names manifest
 * entries that exist and refuse; a key only `unread` or `feature` rows spell
 * cannot show, and one a `wording` or `file` row spells can.
 *
 * Plausible failures: a surface regeneration that adds a pattern the reader
 * then judges by no row, a row whose refusing entry was renamed, a narrowed
 * spelling that leaves a written key spelled by an unread row alone.
 */

import { describe, expect, it } from "vitest";
import { generatedWordingRoles } from "@/lib/domain/generatedWording";
import { GENERATED_APP_STRING_PATTERNS } from "../appStringKeys";
import {
	GENERATED_STRING_PRODUCERS,
	generatedKeyCanShow,
	generatedStringProducersOf,
} from "../generatedStringProducers";
import { loadManifest } from "../surface/__tests__/loadManifest";

describe("the producer table", () => {
	it("holds one row for each generated pattern of the surface, and no other", () => {
		const surface = [...loadManifest().items.keys()]
			.filter((key) => key.startsWith("app-string-id:"))
			.map((key) => key.slice("app-string-id:".length));
		expect(Object.keys(GENERATED_STRING_PRODUCERS).sort()).toEqual(
			surface.sort(),
		);
		// The reader's generated patterns are the surface's less the project space's own.
		for (const pattern of GENERATED_APP_STRING_PATTERNS)
			expect(surface).toContain(pattern);
	});

	it("names refusing manifest entries for each feature, and real roles for each wording", () => {
		const entries = new Map(
			loadManifest().inventory.map((entry) => [entry.id, entry]),
		);
		for (const [pattern, row] of Object.entries(GENERATED_STRING_PRODUCERS)) {
			if (row.kind === "feature")
				for (const id of row.entries)
					expect(entries.get(id)?.disposition, `${pattern}: ${id}`).toBe(
						"REFUSED",
					);
			if (row.kind === "wording") {
				expect(row.roles.length, pattern).toBeGreaterThan(0);
				for (const role of row.roles)
					expect(Object.hasOwn(generatedWordingRoles, role), role).toBe(true);
			}
		}
	});

	it("reads a key only unread or feature producers spell as one no screen shows", () => {
		for (const key of [
			"forms.m0f0.submit_notification_label",
			"cchq.referral",
			"referral_lists.m2",
			"case_search.m0.again",
			"case_search_again.m0.again.icon",
			"case_search.m0.again.audio",
			"search_command.m4",
			"m0.case_short.title",
			"m1.search_long.title",
			"custom_assertion.m0.f1.3",
			"reports.0123abcd",
			"cchq.reports_last_updated_on",
		])
			expect(generatedKeyCanShow(key), key).toBe(false);
	});

	it("leaves a detail title key to no producer, since HQ titles every detail with cchq.case", () => {
		expect(generatedStringProducersOf("m0.case_short.title")).toEqual([]);
	});

	it("reads a key a wording or file producer spells as one a screen can show", () => {
		for (const key of [
			"modules.m0",
			"modules.m0.badge",
			"modules.m0.icon",
			"forms.m0f1",
			"forms.m0f1.badge",
			"forms.m0f1.submit_label",
			"case_search.m0",
			"case_search.m0.inputs",
			"m0.case_long.tab.1.title",
			"m0.case_short.case_name_1.header",
			"m0.case_short.case_status_1.enum.kopen",
			"search_property.m0.name",
			"search_property.m0.name.hint",
			"cchq.case",
			"lang.current",
		])
			expect(generatedKeyCanShow(key), key).toBe(true);
	});
});
