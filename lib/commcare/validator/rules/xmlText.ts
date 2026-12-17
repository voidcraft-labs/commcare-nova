import type { BlueprintDoc } from "@/lib/domain";
import { partAnswerBy } from "@/lib/domain/answers";
import { xmlTextIssue } from "../../xmlText";
import { type ValidationError, validationError } from "../errors";

// Path and label belong to the caller. A question or translation can be
// shared by two documents even when its place or name differs.
const textFindings = partAnswerBy(
	"XML text in an authored value",
	(path: string, label: string, omitPurpose: boolean) => [
		path,
		label,
		omitPurpose,
	],
	(value: object, path: string, label: string, omitPurpose: boolean) => {
		const errors: ValidationError[] = [];
		if (omitPurpose) {
			for (const [key, child] of Object.entries(value))
				if (key !== "purpose") visit(child, `${path}.${key}`, label, errors);
		} else visit(value, path, label, errors);
		return errors;
	},
);

function visit(
	value: unknown,
	path: string,
	label: string,
	errors: ValidationError[],
): void {
	if (typeof value === "string") {
		const character = xmlTextIssue(value);
		if (character !== undefined) {
			errors.push(
				validationError(
					"APP_TEXT_UNREPRESENTABLE",
					"app",
					`${label} contains an unsupported character (${character}). Remove that character so CommCare can preserve the text.`,
					{},
					{ path, character, label },
				),
			);
		}
	} else if (Array.isArray(value)) {
		value.forEach((child, index) => {
			visit(child, `${path}[${index}]`, label, errors);
		});
	} else if (value !== null && typeof value === "object") {
		for (const [key, child] of Object.entries(value)) {
			visit(child, `${path}.${key}`, label, errors);
		}
	}
}
/**
 * Text inside an emitted definition must survive XML before any serializer
 * touches it. Walk stored values, including typed expression literals and
 * dormant translations, so edits cannot introduce a later export dead end.
 * Purpose notes, preview personas, and human-applied automations are not wire
 * definitions. Derived indexes are deliberately outside this inventory too.
 */
export function authoredXmlText(doc: BlueprintDoc): ValidationError[] {
	const errors: ValidationError[] = [];
	const check = (
		value: unknown,
		path: string,
		label: string,
		omitPurpose = false,
	) => {
		if (value && typeof value === "object")
			errors.push(...textFindings(value, path, label, omitPurpose));
		else visit(value, path, label, errors);
	};
	check(doc.appName, "appName", "The app name");
	check(doc.caseTypes, "caseTypes", "The case information");
	const localization = doc.localization;
	if (localization)
		for (const language of localization.languageOrder) {
			const source = language === localization.sourceLanguage;
			const entries = source
				? localization.generatedSourceWording
				: localization.translations[language];
			const path = source
				? "localization.generatedSourceWording"
				: `localization.translations.${language}`;
			for (const [unit, entry] of Object.entries(entries ?? {})) {
				if (entry.workerFallback)
					check(
						entry.workerFallback.value,
						`${path}.${unit}.workerFallback.value`,
						"The worker-facing text",
					);
				check(entry.value, `${path}.${unit}.value`, "The translated text");
			}
		}
	for (const [id, module] of Object.entries(doc.modules))
		check(module, `modules.${id}`, `The module "${module.name}"`, true);
	for (const [id, form] of Object.entries(doc.forms))
		check(form, `forms.${id}`, `The form "${form.name}"`, true);
	for (const [id, field] of Object.entries(doc.fields))
		check(field, `fields.${id}`, `The question "${field.id}"`);
	return errors;
}
