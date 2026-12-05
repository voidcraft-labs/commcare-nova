import type { BlueprintDoc } from "./blueprint";
import { caseScalarTextGuards } from "./caseScalarTextGuard";
import { fieldHasWorkerControl, formOfField } from "./fieldForm";
import { type Field, fieldKindCarriesValidation } from "./fields";
import type { Media, RetainedFormMediaRole } from "./multimedia";

/** Form media only supplies an installation while its itext slot is emitted.
 * A control's relevance can hide it from workers without dropping that itext. */
export function formMediaPackagingBundle(
	doc: BlueprintDoc,
	field: Field,
	slot: RetainedFormMediaRole,
): Media | undefined {
	if (!fieldHasWorkerControl(field.kind)) return undefined;
	const retained = field.retainedMedia?.[slot];
	switch (slot) {
		case "label":
			return (
				retained ?? ("label_media" in field ? field.label_media : undefined)
			);
		case "help":
			return retained ?? ("help_media" in field ? field.help_media : undefined);
		case "hint":
			return retained;
		case "constraintMsg": {
			if (!retained || !fieldKindCarriesValidation(field.kind))
				return undefined;
			if ("validate" in field && field.validate !== undefined) return retained;
			const form = formOfField(doc, field.uuid);
			if (form && caseScalarTextGuards(doc, form).has(field.uuid))
				return retained;
			return undefined;
		}
		case "add-empty-caption":
		case "add-caption":
			return field.kind === "repeat" ? retained : undefined;
	}
}
