"use client";

import {
	useBuilderLanguage,
	useLocalizedText,
	useTranslationUnitEditor,
} from "@/components/builder/localization/BuilderLocalizationProvider";
import { useBlueprintMutations } from "@/lib/doc/hooks/useBlueprintMutations";
import { useForm } from "@/lib/doc/hooks/useEntity";
import { makeTranslationUnitId, type Uuid } from "@/lib/domain";
import { InlineField } from "./InlineField";

export function SubmitButtonSection({ formUuid }: { formUuid: Uuid }) {
	const form = useForm(formUuid);
	const { inline } = useBlueprintMutations();
	const { isSource } = useBuilderLanguage();
	const id = makeTranslationUnitId("form", formUuid, "submit-label");
	const editor = useTranslationUnitEditor(id);
	const translated = useLocalizedText(id);
	if (!form || (!isSource && !form.submitLabel)) return null;
	return (
		<InlineField
			label="Submit button in Web Apps"
			value={isSource ? (form.submitLabel?.text ?? "") : (translated ?? "")}
			placeholder="Submit"
			onChange={(text) =>
				isSource
					? inline.updateForm(formUuid, {
							submitLabel: text === "" ? {} : { text },
						})
					: editor.saveTarget(text)
			}
		/>
	);
}

export function SubmissionConfirmationSection({
	formUuid,
}: {
	formUuid: Uuid;
}) {
	const form = useForm(formUuid);
	const { inline } = useBlueprintMutations();
	const { isSource } = useBuilderLanguage();
	const id = makeTranslationUnitId("form", formUuid, "submission-confirmation");
	const editor = useTranslationUnitEditor(id);
	const saved = editor.unit?.explicit?.value ?? editor.unit?.effective;
	const translated = typeof saved === "string" ? saved : undefined;
	if (!form) return null;
	const confirmation = form.submissionConfirmation;
	if (!isSource && !confirmation)
		return (
			<button
				type="button"
				className="text-xs text-nova-text-secondary underline underline-offset-2"
				onClick={() =>
					inline.updateForm(formUuid, { submissionConfirmation: {} })
				}
			>
				Add a Web Apps confirmation
			</button>
		);
	return (
		<InlineField
			label="Confirmation after submitting in Web Apps"
			value={isSource ? (confirmation?.text ?? "") : (translated ?? "")}
			placeholder="Use the default confirmation"
			multiline
			onChange={(text) =>
				isSource
					? inline.updateForm(formUuid, {
							submissionConfirmation: { ...confirmation, text },
						})
					: editor.saveTarget(text)
			}
		/>
	);
}
