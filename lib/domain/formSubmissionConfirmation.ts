import type { BlueprintDoc } from "./blueprint";
import {
	effectiveAppLocalization,
	type LanguageTag,
	makeTranslationUnitId,
} from "./localization";
import { projectedModulePreorder } from "./moduleHierarchy";
import type { Uuid } from "./uuid";

export function configuredFormSubmissionConfirmation(
	doc: BlueprintDoc,
	formUuid: Uuid,
	language: LanguageTag,
): string | undefined {
	const confirmation = doc.forms[formUuid]?.submissionConfirmation;
	if (confirmation === undefined) return undefined;
	const localization = effectiveAppLocalization(doc.localization);
	const unit = makeTranslationUnitId(
		"form",
		formUuid,
		"submission-confirmation",
	);
	const configured =
		language === localization.sourceLanguage
			? confirmation.text
			: localization.translations[language]?.[unit]?.value;
	if (typeof configured === "string") return configured;
	return confirmation.otherAccountLanguages?.[localization.wireCodes[language]];
}

/** The receiver tries the worker's account language and then the default
 * of the released build. Blank values use the next fallback. */
export function formSubmissionConfirmation(
	doc: BlueprintDoc,
	formUuid: Uuid,
	accountLanguage: LanguageTag,
): string | undefined {
	const source = doc.forms[formUuid]?.shadowOf?.form ?? formUuid;
	let receiptForm = source;
	// HQ indexes released forms by their submitted namespace. The last
	// form sharing it supplies the entire receipt, including an empty map.
	for (const moduleUuid of projectedModulePreorder(doc)) {
		for (const candidate of doc.formOrder[moduleUuid] ?? []) {
			if (
				candidate === source ||
				doc.forms[candidate]?.shadowOf?.form === source
			)
				receiptForm = candidate;
		}
	}
	return (
		configuredFormSubmissionConfirmation(doc, receiptForm, accountLanguage) ||
		configuredFormSubmissionConfirmation(
			doc,
			receiptForm,
			effectiveAppLocalization(doc.localization).defaultLanguage,
		) ||
		undefined
	);
}
