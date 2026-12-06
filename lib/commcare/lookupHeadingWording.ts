import type { BlueprintDoc, LanguageTag, Uuid } from "@/lib/domain";
import { installationLanguages } from "@/lib/domain/installationProfiles";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import { recordFromEntries } from "@/lib/domain/records";
import {
	localizeTranslationUnit,
	type TranslationUnit,
} from "@/lib/domain/translationUnits";
import { defaultTableText } from "./appStringKeys";
import { readLocaleValueAsCore } from "./localeFile";
import { holdText, pythonBlank } from "./reader/heldText";
import { cleanTrans, shownText } from "./reader/hqText";

export function lookupHeadingTexts(
	doc: BlueprintDoc,
	unit: TranslationUnit,
): Record<string, string | null> | undefined {
	if (
		unit.role !== "case-list-lookup-result-heading" ||
		unit.owner.kind !== "module"
	)
		return undefined;
	const config = doc.modules[unit.owner.moduleUuid]?.caseListConfig;
	const held = config?.lookupHeadingSources;
	const source = config?.deviceLookup?.resultHeading;
	if (held === undefined || source === undefined) return undefined;
	const app = effectiveAppLocalization(doc.localization);
	const codes = app.languageOrder.map((language) => app.wireCodes[language]);
	const texts = new Map(Object.entries(held.texts));
	if (source !== held.source)
		texts.set(app.wireCodes[app.sourceLanguage], source);
	for (const language of app.languageOrder) {
		if (language === app.sourceLanguage) continue;
		const code = app.wireCodes[language];
		const initial = shownText(held.texts, code, codes);
		const original = initial.ok ? holdText(initial.text) : undefined;
		const current = localizeTranslationUnit(doc, language, unit);
		if (
			current.explicit !== undefined &&
			(current.status !== "out-of-date" || current.explicit.workerFallback) &&
			typeof current.effective === "string"
		) {
			const lexical =
				current.effective !== "" && pythonBlank(current.effective)
					? " "
					: current.effective;
			const saved =
				original !== undefined && original !== "" && pythonBlank(original)
					? " "
					: original;
			if (lexical !== saved) texts.set(code, lexical);
		} else {
			// A cleared translation of an authored value falls back. The
			// saved zero-length and missing entries still choose their locale.
			const saved = held.texts[code];
			if (typeof saved === "string" && saved !== "" && original !== held.source)
				texts.delete(code);
		}
	}
	return recordFromEntries(texts);
}

export function lookupHeadingLocale(
	texts: Readonly<Record<string, string | null>>,
	code: string,
	order: readonly string[],
): string | undefined {
	const shown = cleanTrans(texts, [code, ...order]);
	return shown.ok ? shown.text : undefined;
}

/** Android loads the named locale over the default table of its installation.
 * HQ generates the named file from the app's language order even for a profile. */
export function workerLookupHeading(
	doc: BlueprintDoc,
	unit: TranslationUnit,
	language: LanguageTag,
	profileUuid?: Uuid,
): string | undefined {
	const texts = lookupHeadingTexts(doc, unit);
	if (texts === undefined) return undefined;
	const app = effectiveAppLocalization(doc.localization);
	const named = lookupHeadingLocale(
		texts,
		app.wireCodes[language],
		app.languageOrder.map((tag) => app.wireCodes[tag]),
	);
	if (named !== undefined && named !== "")
		return readLocaleValueAsCore("heading", named);
	const installed = installationLanguages(doc, profileUuid).map(
		(tag) => app.wireCodes[tag],
	);
	for (const code of installed) {
		const translated = lookupHeadingLocale(texts, code, installed);
		if (translated === undefined) continue;
		const fallback = defaultTableText(translated);
		if (fallback !== "") return readLocaleValueAsCore("heading", fallback);
	}
	return "";
}
