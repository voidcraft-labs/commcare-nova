// lib/domain/fields/base.ts
//
// Shared base types for all field kinds. Each base sets a contract that
// its descendants honor; we split bases so no descendant has to override
// (and silently weaken) a parent's invariant.
//
// - `structuralFieldBase` (`{ uuid, id }`) is the minimum any field
//   carries — stable identity + form question/node id. `hidden` extends this
//   directly: CommCare hidden fields have no label (nothing to display).
// - `containerFieldBase` (structural + optional `label`) is for
//   structural containers (`group`, `repeat`).
//   A non-empty label renders visible chrome (header + collapse +
//   nesting frame); an empty/absent label renders structure-only with
//   no visual impact — matching CommCare's behavior for `<group>` /
//   `<repeat>` elements without a `<label>`.
// - `fieldBaseSchema` (structural + required `label` + optional
//   `label_media`) is for every visible-input field kind that
//   genuinely always needs a label.
// - `inputFieldBaseSchema` (fieldBase + the optional input-specific
//   slots: `hint`, `help`, `help_media`, `required`, `relevant`)
//   carries the input-specific wiring used by text/int/select/etc. A
//   field holds no case destination: what a form saves to a case lives
//   on the form's case operations (`forms.ts`).
//
// Two message slots carry media: a visible field's label
// (`label_media`) and an input's help (`help_media`), the image / audio /
// video shown alongside that message's text. They are the slots a CommCare
// runtime draws media for. A hint, a validation message, and a group's or
// repeat's label carry text alone: Android, Formplayer and the Web Apps
// client draw none of their media (the lane holds it:
// `proof/android/predicates.py`, `proof/formplayer/test_media_slots.py`,
// `proof/webapps/test_media_slots.py`). The `_media` suffix (rather than a
// single nested `media` bundle) keeps the carrier prefix legible to
// schema-walk callers, which key off `field.label_media` directly.
//
// There is deliberately NO required-message slot. CommCare's runtime
// (commcare-core, which also backs web apps via FormPlayer) parses no
// `jr:requiredMsg` bind attribute — `XFormParser.parseBindAttributes`
// reads only `required` / `constraint` / `constraintMsg` / `relevant`
// / `calculate`, so a required field that's left blank always shows
// CommCare's built-in prompt. An authoring slot for a custom
// required-message would have no faithful wire target on the target
// runtime, so it isn't offered.
//
// `containerFieldBase` and `fieldBaseSchema` are sibling extensions of
// `structuralFieldBase`, not a chain — each field kind picks the base
// whose label policy matches its semantics.

import { z } from "zod";
import { type Expression, formLogicSchema } from "../expression/types";
import {
	helpOrChoiceMediaSchema,
	type Media,
	mediaSchema,
	type RetainedFormMedia,
	retainedFormMediaSchema,
} from "../multimedia";
import {
	type ProseTemplate,
	proseTemplateSchema,
	proseTemplateText,
	proseText,
} from "../prose";
import { displaySchemas } from "../questionDisplaySchemas";
import { type Uuid, uuidSchema } from "../uuid";

// Re-exported so the per-kind schema files (which extend the bases
// here) can attach the prose schema to their `validate_msg` and the
// expression-AST schema to their `validate` / `default_value` without each
// reaching across to the owning modules directly.
export { formLogicSchema, proseTemplateSchema };

/**
 * Minimum shape every field carries: stable uuid + semantic id. Hidden
 * fields extend this directly (they have no label and no input wiring).
 * Screen position belongs to fieldOrder. A question whose answer is
 * submitted under another group than its own on screen names that group;
 * its place among the group's values follows the order CommCare HQ's form
 * designer writes (`lib/domain/submissionLayout.ts`), never a position of
 * its own.
 */
export type StructuralFieldBase = {
	uuid: Uuid;
	id: string;
	submissionPlacement?: { parent: Uuid };
	lockedInHq?: boolean;
	retainedMedia?: RetainedFormMedia;
};

export const structuralFieldBase = z.strictObject({
	uuid: uuidSchema,
	id: z.string(),
	submissionPlacement: z.strictObject({ parent: uuidSchema }).optional(),
	lockedInHq: z.boolean().optional(),
	retainedMedia: retainedFormMediaSchema.optional(),
});

/**
 * Every visible field has identity, a form question/node id, a display
 * label, and an optional `label_media` for the image/audio/video
 * shown alongside the label.
 */
export type FieldBase = StructuralFieldBase & {
	label: ProseTemplate;
	label_media?: Media;
	plainLabel?: true;
	extended_text?: ProseTemplate;
	qr_code?: ProseTemplate;
	spoken_text?: ProseTemplate;
};

export const fieldBaseSchema = structuralFieldBase.extend({
	banner: displaySchemas.banner.exclude(["hidden"]).optional(),
	itemsPerRow: displaySchemas.itemsPerRow.optional(),
	textAlignment: displaySchemas.textAlignment.optional(),
	hintPlacement: displaySchemas.hintPlacement.optional(),
	label: proseTemplateSchema,
	label_media: mediaSchema.optional(),
	/** The label shows exactly as written, with no markdown form on the wire. Absent: markdown. */
	plainLabel: z.literal(true).optional(),
	/** Text shown in place of the label where the label has no markdown form
	 *  (`plainLabel`, or a form whose text formatting is off), and read aloud on
	 *  Android in place of the label: the label's `long` form. See
	 *  `labelForms.ts`. */
	extended_text: proseTemplateSchema.optional(),
	/** Text Android draws as a QR code beside the label, in place of the label
	 *  image: the label's `qrcode` form. Web Apps ignores it. */
	qr_code: proseTemplateSchema.optional(),
	/** Text Android reads aloud from a speaker button beside the label where
	 *  the label has no audio: the label's `tts` form. Web Apps ignores it. */
	spoken_text: proseTemplateSchema.optional(),
});

/**
 * Container base for structural folders (`group`, `repeat`). The label
 * is optional and carries no media: a non-empty label renders
 * visible chrome (section header, collapse, nesting frame); an
 * empty/absent label renders structure-only with no visual impact —
 * mirroring CommCare's behavior for `<group>` / `<repeat>` elements
 * emitted without a `<label>`.
 *
 * Inheriting from this base instead of overriding `fieldBaseSchema`
 * keeps the "label required" contract on `FieldBase` honest for
 * every visible-input field kind. Container kinds that legitimately
 * allow empty labels go through this base instead.
 */
export const containerFieldBase = structuralFieldBase.extend({
	label: proseTemplateSchema.optional(),
	extended_text: proseTemplateSchema.optional(),
	/** The label shows exactly as written, with no markdown form on the wire. Absent: markdown. */
	plainLabel: z.literal(true).optional(),
});

/**
 * Input-capable fields additionally carry hint / required / relevant,
 * and the help message's text + media pair.
 *
 * Layout of slots:
 *
 *   - `hint` — secondary always-visible text under the label, text alone.
 *   - `help` + `help_media` — tap-to-expand longer-form text.
 *   - `required` (XPath / `true()`) — gates whether the field must be
 *     answered. There is no companion message slot: CommCare's runtime
 *     has no `jr:requiredMsg` attribute, so the blank-required prompt
 *     is always CommCare's built-in string (see the file header).
 *
 * The validation message, `validate_msg`, lives only on the per-kind
 * schemas that support validation (text / int / decimal / etc.), and
 * carries text alone.
 */
export type InputFieldBase = FieldBase & {
	hint?: ProseTemplate;
	extended_hint?: ProseTemplate;
	help?: ProseTemplate;
	extended_help?: ProseTemplate;
	help_media?: Media;
	plainHelp?: true;
	required?: Expression; // an expression, or the "true()" sentinel
	relevant?: Expression;
};

export const inputFieldBaseSchema = fieldBaseSchema.extend({
	hint: proseTemplateSchema.optional(),
	extended_hint: proseTemplateSchema.optional(),
	help: proseTemplateSchema.optional(),
	extended_help: proseTemplateSchema.optional(),
	/** No inline video: only a question's label plays one. */
	help_media: helpOrChoiceMediaSchema.optional(),
	/** The help text shows exactly as written on Android, with no markdown form on the wire.
	 *  Absent: markdown. */
	plainHelp: z.literal(true).optional(),
	required: formLogicSchema.optional(),
	/** An imported case name is checked by the saved question validation. */
	caseNameUsesSavedValidation: z.literal(true).optional(),
	/** HQ requires the hidden case-name value and keeps this question’s own Required rule. */
	caseNameUsesSavedRequired: z.literal(true).optional(),
	relevant: formLogicSchema.optional(),
});

/** Questions whose collected or attached answer can start with a value and
 * be checked by an expression when the worker leaves the screen. */
export const checkedInputFieldBaseSchema = inputFieldBaseSchema.extend({
	validate: formLogicSchema.optional(),
	validate_msg: proseTemplateSchema.optional(),
	extended_validate_msg: proseTemplateSchema.optional(),
	default_value: formLogicSchema.optional(),
});

/**
 * Select option value + label pair plus an optional `media` slot, so
 * each option can show its own image / audio / video alongside its
 * label text — useful for visual-pick UIs ("pick which symptom
 * matches this image" etc.).
 *
 * `uuid` is the option's required stable identity for granular per-option
 * mutations (so two members editing different options merge). The options
 * array owns sequence; an option carries no parallel ordering property.
 */
export type SelectOption = {
	value: string;
	label: ProseTemplate;
	extended_text?: ProseTemplate;
	media?: Media;
	/** The label shows exactly as written, with no markdown form on the wire. Absent: markdown. */
	plainLabel?: true;
	uuid: Uuid;
};

export const selectOptionSchema = z.strictObject({
	value: z.string(),
	label: proseTemplateSchema,
	extended_text: proseTemplateSchema.optional(),
	/** No inline video: only a question's label plays one. */
	media: helpOrChoiceMediaSchema.optional(),
	/** The label shows exactly as written, with no markdown form on the wire. Absent: markdown. */
	plainLabel: z.literal(true).optional(),
	uuid: uuidSchema,
});

/**
 * A fresh select's two starter options, named so the user's only job is
 * renaming them. The select schemas admit one option or more (`options`
 * is `.min(1)`); two starters show the shape of a list. Shared by every surface that mints a select with no
 * authored options yet: the builder's insert picker and the builder's
 * convert-to-select gesture (the SA passes real options instead, so its
 * paths never consume this).
 */
export const DEFAULT_SELECT_OPTIONS: readonly Pick<
	SelectOption,
	"value" | "label"
>[] = [mintSelectOptionPlaceholder(1), mintSelectOptionPlaceholder(2)];

/**
 * The placeholder choice Nova mints at position `n` when nobody has named
 * one yet: value `option_n` under the label "Option n". The one minter
 * behind `DEFAULT_SELECT_OPTIONS`, the options editor's "Add option", and
 * the fallback value a refusal suggests when neither the value nor the
 * label has a word to keep, so the recognizer below cannot drift from what
 * was minted.
 */
export function mintSelectOptionPlaceholder(
	n: number,
): Pick<SelectOption, "value" | "label"> {
	return { value: `option_${n}`, label: proseText(`Option ${n}`) };
}

/**
 * Whether an option still reads exactly as `mintSelectOptionPlaceholder`
 * left it, at ANY position: value `option_N` under the label "Option N"
 * for one and the same N, with no structural references. Nobody chose either side of such a row, so the
 * first real label it is given may also name the value; once either side
 * has been edited the two are independent.
 */
export function isMintedSelectOptionPlaceholder(
	option: Pick<SelectOption, "value" | "label">,
): boolean {
	if (option.label.parts.some((part) => part.kind !== "text")) return false;
	const match = /^option_([1-9]\d*)$/.exec(option.value);
	if (match === null) return false;
	const minted = mintSelectOptionPlaceholder(Number(match[1]));
	return (
		proseTemplateText(option.label).trim() === proseTemplateText(minted.label)
	);
}
