/** Dependent-state maintenance for translation overlays. */

import type { Draft } from "immer";
import type { BlueprintDoc, BlueprintDocShape } from "@/lib/domain";
import { snapshotTranslationUnits } from "@/lib/domain";
import {
	isEnglishOnlyLocalization,
	type LanguageTag,
	translationSourceFingerprintsEqual,
} from "@/lib/domain/localization";

/**
 * What the end of a batch removes from its translation overlays, as data
 * read from the batch's settled end (`localizationClosing`) and written by
 * `applyLocalizationClosing`.
 */
export interface LocalizationClosing {
	/** The entries of each target language that no unit of the end owns. */
	readonly orphanedTranslations: ReadonlyMap<LanguageTag, readonly string[]>;
	/** The source's generated wording that no unit of the end owns. */
	readonly orphanedGeneratedWording: readonly string[];
	/** Whether the source's generated wording holds no entry once the
	 *  orphans go, so its map goes with them. */
	readonly dropsGeneratedWording: boolean;
	/** Whether the localization, pruned, is exactly English only, so its
	 *  root goes. */
	readonly dematerializes: boolean;
}

/**
 * What the end of a batch, `doc`, removes from its translation overlays;
 * nothing where it removes nothing.
 *
 * Translation entries are owned by a deterministic unit in the current
 * Blueprint. Removing that owner (or changing a semantic keyed item into a
 * different unit) removes its dependent overlays in the same command, just as
 * removing a form removes its fields. Source text edits keep the same unit and
 * therefore retain the old entry as an explicit out-of-date value.
 *
 * A Search screen title turned off in the source holds a unit with a blank
 * source, which every language shows as no title unless it gives itself one
 * (a translation of the blank). An entry taken from the title the source
 * had before translates nothing the unit now holds, and nothing can bring it
 * up to date (there is no source to translate), so turning the title off
 * removes it, as removing the title removed its unit.
 *
 * An absent root is the canonical spelling of the exact English-only state,
 * so a batch that ends there, once its orphans go, deletes the materialized
 * shell instead of persisting a second spelling of the same document. The
 * prune decides it: the generated wording it empties is the only part of the
 * English-only test it changes, so the test is asked of the localization as
 * the prune leaves it.
 *
 * The units are the end's own (`snapshotTranslationUnits`), derived once for
 * it and kept, so the commit gate that judges the end reads the same answer.
 * A document that holds no entry has none to remove, and reads no unit.
 */
export function localizationClosing(
	doc: BlueprintDoc,
): LocalizationClosing | undefined {
	const localization = doc.localization;
	if (localization === undefined) return undefined;
	const generated = localization.generatedSourceWording;
	const orphanedTranslations = new Map<LanguageTag, readonly string[]>();
	let orphanedGeneratedWording: readonly string[] = [];
	const held = [...Object.values(localization.translations), generated];
	if (held.some((entries) => Object.keys(entries ?? {}).length > 0)) {
		const units = snapshotTranslationUnits(doc);
		const orphaned = (
			entries: NonNullable<typeof generated>,
			isGenerated: boolean,
		) =>
			Object.entries(entries).flatMap(([unitId, entry]) => {
				const unit = units.get(unitId);
				return unit === undefined ||
					(!isGenerated &&
						unit.role === "search-screen-title" &&
						unit.source === "" &&
						!translationSourceFingerprintsEqual(
							entry.sourceFingerprint,
							unit.sourceFingerprint,
						))
					? [unitId]
					: [];
			});
		for (const [language, entries] of Object.entries(
			localization.translations,
		)) {
			const orphans = orphaned(entries, false);
			if (orphans.length > 0)
				orphanedTranslations.set(language as LanguageTag, orphans);
		}
		if (generated !== undefined)
			orphanedGeneratedWording = orphaned(generated, true);
	}
	const dropsGeneratedWording =
		generated !== undefined &&
		Object.keys(generated).length === orphanedGeneratedWording.length;
	const { generatedSourceWording: _dropped, ...withoutGenerated } =
		localization;
	const dematerializes = isEnglishOnlyLocalization(
		dropsGeneratedWording ? withoutGenerated : localization,
	);
	if (
		orphanedTranslations.size === 0 &&
		orphanedGeneratedWording.length === 0 &&
		!dropsGeneratedWording &&
		!dematerializes
	)
		return undefined;
	return {
		orphanedTranslations,
		orphanedGeneratedWording,
		dropsGeneratedWording,
		dematerializes,
	};
}

/** Remove from `draft`'s translation overlays what `closing` names. */
export function applyLocalizationClosing(
	draft: Draft<BlueprintDocShape>,
	closing: LocalizationClosing,
): void {
	const localization = draft.localization;
	if (localization === undefined) return;
	if (closing.dematerializes) {
		delete draft.localization;
		return;
	}
	for (const [language, unitIds] of closing.orphanedTranslations) {
		const entries = localization.translations[language];
		if (entries !== undefined)
			for (const unitId of unitIds) delete entries[unitId];
	}
	if (closing.dropsGeneratedWording) delete localization.generatedSourceWording;
	else if (localization.generatedSourceWording !== undefined)
		for (const unitId of closing.orphanedGeneratedWording)
			delete localization.generatedSourceWording[unitId];
}
