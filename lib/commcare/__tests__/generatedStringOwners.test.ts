/**
 * Every string Nova's build writes under a key CommCare HQ generates is one
 * output's own wording.
 *
 * Contract: a reading judges an override HQ holds under a generated key
 * against the strings Nova's build makes of the document
 * (`reader/generatedTranslationKeys.ts`). An override of a key the table
 * writes that no generated wording unit owns has no Nova home, so each key
 * the table writes under a generated pattern is owned by a wording unit
 * (`AppStringTable.wordingUnits`), or is a file path a media map or an image
 * map writes (judged by what HQ's build shows there), or is `lang.current`,
 * which only a calculated column's `$lang` reads and which a wording owns
 * wherever the document has one.
 *
 * Each owned key's unit has a role the producer table
 * (`generatedStringProducers.ts`) names for a producer that spells the key,
 * so the table says truly where an override of each key Nova writes lands.
 *
 * Plausible failure: an emitter that starts writing a generated key (a new
 * HQ output Nova learns to print) without registering the output's wording,
 * which would leave a builder's override of it in HQ unreadable; or a role
 * that writes under a pattern the table gives to another producer.
 *
 * The documents are every targeted and producer document Nova's publish
 * admits, and fixed-seed draws of the suite, advanced, menu-screen and names
 * generators.
 */

import * as fc from "fast-check";
import { expect, it } from "vitest";
import {
	GENERATED_APP_STRING_PATTERNS,
	generatedAppStringPatternSpells,
} from "@/lib/commcare/appStringKeys";
import { localAppStringTable } from "@/lib/commcare/appStrings";
import { generatedStringProducersOf } from "@/lib/commcare/generatedStringProducers";
import type { BlueprintDoc } from "@/lib/domain";
import { snapshotTranslationUnits } from "@/lib/domain/translationUnits";
import type { LookupTableDefinition } from "@/lib/lookup/types";
import {
	hydrated,
	publishedCorpus,
	publishRefuses,
} from "../reader/__tests__/publishedDocuments";
import { advancedDocArbitrary } from "./advancedDocArbitrary";
import { menuScreenDocArbitrary } from "./menuScreenDocArbitrary";
import { namesDocArbitrary } from "./namesDocArbitrary";
import { suiteDocArbitrary } from "./suiteDocArbitrary";

/** The patterns that spell `key` whole. */
function spelling(key: string): string[] {
	return GENERATED_APP_STRING_PATTERNS.filter((pattern) =>
		generatedAppStringPatternSpells(pattern, key),
	);
}

/** Whether a media map writes `key`: a menu's, a form's, a case list item's or a Register
 *  button's icon or audio. */
function isNavigationFile(patterns: readonly string[]): boolean {
	return patterns.some(
		(pattern) => pattern.endsWith(".icon") || pattern.endsWith(".audio"),
	);
}

it("writes every generated string as one output's wording", {
	// Each document compiles once; the corpus and the draws are the evidence.
	timeout: 300_000,
}, () => {
	const unowned = new Map<string, string[]>();
	const misplaced = new Map<string, string[]>();
	let tables = 0;
	const census = (
		doc: BlueprintDoc,
		definitions: readonly LookupTableDefinition[],
		where: string,
	) => {
		const table = localAppStringTable(doc, definitions);
		const units = snapshotTranslationUnits(doc);
		tables++;
		for (const [language, strings] of Object.entries(table.languages))
			for (const key of Object.keys(strings)) {
				const patterns = spelling(key);
				if (patterns.length === 0) continue;
				const unit =
					table.wordingUnits && Object.hasOwn(table.wordingUnits, key)
						? table.wordingUnits[key]
						: undefined;
				if (unit !== undefined) {
					// The unit's role is one a producer that spells the key names.
					const role = units.get(unit)?.generated?.role;
					const named = generatedStringProducersOf(key).some(
						({ row }) =>
							(row.kind === "wording" || row.kind === "file") &&
							role !== undefined &&
							(row.roles ?? []).includes(role),
					);
					if (!named) {
						const row = `role ${role ?? "none"} of ${patterns.join(" | ")}`;
						const examples = misplaced.get(row) ?? [];
						if (examples.length < 4) examples.push(`${where} ${key}`);
						misplaced.set(row, examples);
					}
					continue;
				}
				if (table.imageLocales?.has(key) || isNavigationFile(patterns))
					continue;
				if (key === "lang.current") continue;
				const row = patterns.join(" | ");
				const examples = unowned.get(row) ?? [];
				if (examples.length < 4)
					examples.push(`${where} ${language} ${key}=${strings[key]}`);
				unowned.set(row, examples);
			}
	};
	for (const document of publishedCorpus()) {
		const doc = hydrated(document);
		if (publishRefuses(document, doc)) continue;
		census(doc, document.lookup?.definitions ?? [], document.id);
	}
	for (const [name, arbitrary, seed] of [
		["suite", suiteDocArbitrary, 20261208],
		["advanced", advancedDocArbitrary, 20261209],
		["menu-screens", menuScreenDocArbitrary, 20261210],
		["names", namesDocArbitrary, 20261211],
	] as const)
		for (const [index, doc] of fc
			.sample(arbitrary, { seed, numRuns: 80 })
			.entries())
			census(doc, [], `${name}#${index}`);
	expect(tables).toBeGreaterThan(320);
	expect(Object.fromEntries(unowned)).toEqual({});
	expect(Object.fromEntries(misplaced)).toEqual({});
});
