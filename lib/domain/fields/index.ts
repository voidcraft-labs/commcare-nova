// lib/domain/fields/index.ts
//
// Public barrel: Field discriminated union, ContainerField, fieldKinds
// tuple, fieldRegistry, isContainer type guard.
//
// Three kinds are containers (`group`, `repeat`, `section`): their children
// are the fields whose `fieldOrder` entry names them. A section is its own
// kind rather than a flag on group because it has no slots (no relevant, no
// media), lives only at a form's root, and is always a field-list on the
// wire; a group is none of those by construction.
//
// This file is the ONLY place anything outside lib/domain/ imports from
// the fields/ directory. Individual kind files are private.
//
// Per-kind editor schemas live at
// `components/builder/editor/fieldEditorSchemas.ts` rather than here —
// keeping them out of the domain barrel keeps the kind files free of
// UI imports, which is what makes the `fieldKinds`/`fieldRegistry`
// module graph acyclic with the XPathField/reference provider chain.

import { z } from "zod";
import { multiChoiceLayoutSchema } from "../choicePresentation";
import { fieldDisplaySettingsFor } from "../fieldDisplay";
import type { FieldKindMetadata } from "../kinds";
import type { ProseTemplate } from "../prose";
import { hasOtherDisplay, webShowsHintInEntry } from "../questionDisplay";
import { type AudioField, audioFieldMetadata, audioFieldSchema } from "./audio";
import {
	type BarcodeField,
	barcodeFieldMetadata,
	barcodeFieldSchema,
} from "./barcode";
import {
	type CaseChangeField,
	caseChangeFieldMetadata,
	caseChangeFieldSchema,
} from "./caseChange";
import {
	type ConnectActivityField,
	connectActivityFieldMetadata,
	connectActivityFieldSchema,
} from "./connectActivity";
import { type DateField, dateFieldMetadata, dateFieldSchema } from "./date";
import {
	type DatetimeField,
	datetimeFieldMetadata,
	datetimeFieldSchema,
} from "./datetime";
import {
	type DecimalField,
	decimalFieldMetadata,
	decimalFieldSchema,
} from "./decimal";
import { type FileField, fileFieldMetadata, fileFieldSchema } from "./file";
import {
	type GeopointField,
	geopointFieldMetadata,
	geopointFieldSchema,
} from "./geopoint";
import {
	type GroupField,
	groupBornFieldList,
	groupFieldMetadata,
	groupFieldSchema,
} from "./group";
import {
	type HiddenField,
	hiddenFieldMetadata,
	hiddenFieldSchema,
} from "./hidden";
import {
	type ImageField,
	imageDimensionSchema,
	imageFieldMetadata,
	imageFieldSchema,
} from "./image";
import { type IntField, intFieldMetadata, intFieldSchema } from "./int";
import { type LabelField, labelFieldMetadata, labelFieldSchema } from "./label";
import {
	type MultiSelectField,
	multiSelectFieldMetadata,
	multiSelectFieldSchema,
} from "./multiSelect";
import {
	type CountBoundRepeatField,
	countBoundRepeatSchema,
	type QueryBoundRepeatField,
	queryBoundRepeatSchema,
	type RepeatField,
	type RepeatMode,
	repeatFieldMetadata,
	repeatFieldSchema,
	repeatModes,
	type UserControlledRepeatField,
	userControlledRepeatSchema,
} from "./repeat";
import {
	type SecretField,
	secretFieldMetadata,
	secretFieldSchema,
} from "./secret";
import {
	type SectionField,
	sectionFieldMetadata,
	sectionFieldSchema,
} from "./section";
import type { SelectOptionsSource } from "./selectOptionsSource";
import {
	type SignatureField,
	signatureFieldMetadata,
	signatureFieldSchema,
} from "./signature";
import {
	type SingleSelectField,
	singleSelectFieldMetadata,
	singleSelectFieldSchema,
} from "./singleSelect";
import {
	TEXT_KEYPADS,
	type TextField,
	textFieldMetadata,
	textFieldSchema,
} from "./text";
import { type TimeField, timeFieldMetadata, timeFieldSchema } from "./time";
import { type VideoField, videoFieldMetadata, videoFieldSchema } from "./video";

// Order here defines iteration order for the type picker + docs.
export const fieldKinds = [
	"text",
	"int",
	"decimal",
	"date",
	"time",
	"datetime",
	"single_select",
	"multi_select",
	"geopoint",
	"image",
	"audio",
	"video",
	"file",
	"barcode",
	"signature",
	"label",
	"hidden",
	"case_change",
	"connect_activity",
	"secret",
	"group",
	"repeat",
	"section",
] as const;

export type FieldKind = (typeof fieldKinds)[number];

/**
 * The capture kinds — every kind whose answer is an attachment rather
 * than a value the worker types. They share one schema shape (label +
 * hint, help, required, relevant, validation and a starting value; a case
 * operation saves a link to the file through a `capture-link` write
 * value) and one wire shape
 * (`<upload mediatype>` over a `binary` bind).
 *
 * This tuple is the single home for "which kinds are captures". The
 * reference-slot registry's applicability group, the CommCare emitter's
 * mediatype table, and the validator's case-property rejection all read
 * it, so a new capture kind cannot be a capture on one surface and an
 * ordinary field on another.
 *
 * `signature` is a capture even though the wire collapses it onto
 * `image/*` + `appearance="signature"`: every worker-visible property
 * differs (a canvas rather than a file picker, a different accepted-file
 * list, PNG output), so Nova models it as its own kind rather than
 * inheriting the wire's collapsing.
 */
export const captureFieldKinds = [
	"image",
	"audio",
	"video",
	"signature",
	"file",
] as const satisfies readonly FieldKind[];

export type CaptureFieldKind = (typeof captureFieldKinds)[number];

/** Is this kind an attachment capture rather than a typed value? */
export function isCaptureFieldKind(kind: string): kind is CaptureFieldKind {
	return (captureFieldKinds as readonly string[]).includes(kind);
}

/** A field whose answer is an attachment name. */
export type CaptureField = Extract<Field, { kind: CaptureFieldKind }>;

/**
 * Narrow a field to the capture variants.
 *
 * The entity-level twin of `isCaptureFieldKind`: narrowing the KIND
 * string leaves the field itself unnarrowed, so a consumer that needs to
 * pass the field on (a renderer, an emitter) needs this instead.
 */
export function isCaptureField(field: Field): field is CaptureField {
	return isCaptureFieldKind(field.kind);
}

/**
 * Two-arm union over all field kinds. The first arm is a fast
 * `discriminatedUnion("kind", ...)` over every kind EXCEPT repeat; the
 * second arm is `repeatFieldSchema`, itself a `discriminatedUnion` on
 * `repeat_mode` over the three repeat variants.
 *
 * Why split: `z.discriminatedUnion("kind", ...)` requires each member to
 * carry a unique `kind` literal, but the three repeat variants
 * (`user_controlled`, `count_bound`, `query_bound`) all share
 * `kind: "repeat"`. Splitting into a two-arm `z.union` lets each layer
 * use a true discriminated union: the parent narrows on `kind` for
 * non-repeat fields in O(1); when `kind === "repeat"` the parent falls
 * through to the second arm, which narrows on `repeat_mode`, again
 * O(1). Net cost vs. a flat `discriminatedUnion("kind", ...)` is one
 * extra arm-comparison for repeat fields.
 *
 * **Narrowing is two-tiered for repeats.** `kind === "repeat"` selects
 * `RepeatField` (the union of three variants); `repeat_mode` narrows
 * further within that. A flat `switch (f.kind)` cannot reach the three
 * repeat variants directly — it lands on a single repeat case that
 * still has `repeat_mode` as a sub-discriminator. Consumers that need
 * to dispatch on a specific repeat variant must branch on `repeat_mode`
 * after the kind narrowing.
 */
const fieldUnionSchema = z.union([
	z.discriminatedUnion("kind", [
		textFieldSchema,
		intFieldSchema,
		decimalFieldSchema,
		dateFieldSchema,
		timeFieldSchema,
		datetimeFieldSchema,
		singleSelectFieldSchema,
		multiSelectFieldSchema,
		geopointFieldSchema,
		imageFieldSchema,
		audioFieldSchema,
		videoFieldSchema,
		fileFieldSchema,
		barcodeFieldSchema,
		signatureFieldSchema,
		labelFieldSchema,
		hiddenFieldSchema,
		caseChangeFieldSchema,
		connectActivityFieldSchema,
		secretFieldSchema,
		groupFieldSchema,
		sectionFieldSchema,
	]),
	repeatFieldSchema,
]);

export const fieldSchema = fieldUnionSchema;

export type Field = z.infer<typeof fieldSchema>;

export type ContainerField = Extract<
	Field,
	{ kind: "group" | "repeat" | "section" }
>;

export const fieldRegistry: { [K in FieldKind]: FieldKindMetadata<K> } = {
	text: textFieldMetadata,
	int: intFieldMetadata,
	decimal: decimalFieldMetadata,
	date: dateFieldMetadata,
	time: timeFieldMetadata,
	datetime: datetimeFieldMetadata,
	single_select: singleSelectFieldMetadata,
	multi_select: multiSelectFieldMetadata,
	geopoint: geopointFieldMetadata,
	image: imageFieldMetadata,
	audio: audioFieldMetadata,
	video: videoFieldMetadata,
	file: fileFieldMetadata,
	barcode: barcodeFieldMetadata,
	signature: signatureFieldMetadata,
	label: labelFieldMetadata,
	hidden: hiddenFieldMetadata,
	case_change: caseChangeFieldMetadata,
	connect_activity: connectActivityFieldMetadata,
	secret: secretFieldMetadata,
	group: groupFieldMetadata,
	repeat: repeatFieldMetadata,
	section: sectionFieldMetadata,
};

export type { RepeatMode };
// `RepeatMode` (the three `repeat_mode` discriminator literals) comes
// from `./repeat`, where the `repeatModes` tuple is declared beside the
// variant schemas it names. The repeat kind's schema is a
// `z.discriminatedUnion("repeat_mode", [...])` over those variants —
// each carries its own key set (`repeat_count` for count-bound,
// `data_source` for query-bound) — and the umbrella `repeatFieldSchema`
// has no `.shape` of its own.
export { repeatModes };

/**
 * Per-kind key sets — every property name the `kind`'s schema declares.
 * Built once at module load by reading `.shape` off each kind's
 * `ZodObject` schema. Repeat is the one kind whose schema is a
 * `discriminatedUnion` (one variant per `repeat_mode`); the umbrella
 * entry holds the union of every variant's keys so a consumer that
 * doesn't know the mode yet still has a complete-enough filter to apply
 * before validation. Per-variant key sets live in
 * `repeatVariantKeySets`.
 *
 * Used by `reconcileFieldForKind` to filter a candidate field-shaped
 * object down to the destination kind's schema keys before parsing —
 * dropping properties the destination kind doesn't declare so the parse
 * step is a real validation step rather than a tolerant strip.
 */
const fieldKindKeySets: Record<FieldKind, ReadonlySet<string>> = {
	text: new Set(Object.keys(textFieldSchema.shape)),
	int: new Set(Object.keys(intFieldSchema.shape)),
	decimal: new Set(Object.keys(decimalFieldSchema.shape)),
	date: new Set(Object.keys(dateFieldSchema.shape)),
	time: new Set(Object.keys(timeFieldSchema.shape)),
	datetime: new Set(Object.keys(datetimeFieldSchema.shape)),
	single_select: new Set(Object.keys(singleSelectFieldSchema.shape)),
	multi_select: new Set(Object.keys(multiSelectFieldSchema.shape)),
	geopoint: new Set(Object.keys(geopointFieldSchema.shape)),
	image: new Set(Object.keys(imageFieldSchema.shape)),
	audio: new Set(Object.keys(audioFieldSchema.shape)),
	video: new Set(Object.keys(videoFieldSchema.shape)),
	file: new Set(Object.keys(fileFieldSchema.shape)),
	barcode: new Set(Object.keys(barcodeFieldSchema.shape)),
	signature: new Set(Object.keys(signatureFieldSchema.shape)),
	label: new Set(Object.keys(labelFieldSchema.shape)),
	hidden: new Set(Object.keys(hiddenFieldSchema.shape)),
	case_change: new Set(Object.keys(caseChangeFieldSchema.shape)),
	connect_activity: new Set(Object.keys(connectActivityFieldSchema.shape)),
	secret: new Set(Object.keys(secretFieldSchema.shape)),
	group: new Set(Object.keys(groupFieldSchema.shape)),
	section: new Set(Object.keys(sectionFieldSchema.shape)),
	// Repeat is a discriminated union — its umbrella key set is the union
	// of every variant's keys. Consumers that know the mode use the per-
	// variant key set instead.
	repeat: new Set([
		...Object.keys(userControlledRepeatSchema.shape),
		...Object.keys(countBoundRepeatSchema.shape),
		...Object.keys(queryBoundRepeatSchema.shape),
	]),
};

const repeatVariantKeySets: Record<RepeatMode, ReadonlySet<string>> = {
	user_controlled: new Set(Object.keys(userControlledRepeatSchema.shape)),
	count_bound: new Set(Object.keys(countBoundRepeatSchema.shape)),
	query_bound: new Set(Object.keys(queryBoundRepeatSchema.shape)),
};

/**
 * Project an object down to a precomputed set of allowed keys.
 *
 * Used at the boundary between a runtime shape (a doc-store state, a
 * patched field candidate) and a schema-validated entity, where the
 * runtime shape carries known extras (action methods, indices, stale
 * keys from a kind change) the schema doesn't. Filtering before parsing
 * is the explicit alternative to relying on Zod's strip behavior — strip
 * silently dropped unknowns, strict rejects them. Filtering reduces the
 * parse to a real validation step (asserting the picked shape is valid)
 * rather than a projection trick.
 *
 * Callers precompute `allowedKeys` from `Object.keys(schema.shape)` at
 * module load so this helper is a tight loop on the hot path. Returns
 * a fresh `Partial<T>` — every input key is optional in the output, since
 * the picked subset depends on the runtime allowedKeys set.
 */
export function pickByKeys<T extends Record<string, unknown>>(
	source: T,
	allowedKeys: ReadonlySet<string>,
): Partial<T> {
	const picked: Partial<T> = {};
	for (const [key, value] of Object.entries(source)) {
		if (allowedKeys.has(key)) {
			(picked as Record<string, unknown>)[key] = value;
		}
	}
	return picked;
}

/**
 * Filter a candidate field-shaped object to the keys a target kind's
 * schema declares. For non-repeat kinds the lookup is direct; for repeat
 * the variant is selected by `repeat_mode` if present, falling back to
 * the umbrella (every-variant) key set when the mode hasn't been chosen
 * yet. Returns a fresh object — never mutates the source.
 *
 * Two consumers:
 *   - `reconcileFieldForKind`: projects a field into a different kind's
 *     shape during a `convertField` mutation, dropping source-kind keys
 *     the destination doesn't declare.
 *   - The `updateField` reducer: drops stale mode-specific keys when a
 *     repeat-kind patch switches `repeat_mode`. The type-level patch
 *     guard catches cross-kind misuse at compile time, but it can't
 *     reach into the repeat union's `repeat_mode` discriminator — a
 *     spread `{ ...countBound, repeat_mode: "user_controlled" }`
 *     leaves `repeat_count` behind, which the strict per-variant schema
 *     would reject. Filtering here is the targeted runtime cleanup.
 */
export function pickFieldKeysForKind(
	source: Record<string, unknown>,
	toKind: FieldKind,
): Record<string, unknown> {
	const keys =
		toKind === "repeat"
			? pickRepeatKeySet(source.repeat_mode)
			: fieldKindKeySets[toKind];
	return pickByKeys(source, keys);
}

/**
 * Does the given field kind's schema declare `key`? Reads the precomputed
 * per-kind key set, so it answers from the SCHEMA — not from a particular
 * field instance, where an unset optional slot (e.g. an unattached
 * `label_media`) is absent as an own property even though the kind
 * supports it. That distinction is exactly why the media-attach tools
 * can't use `key in field`: a field with no media yet would falsely read
 * as "doesn't support this slot."
 *
 * For `repeat` it uses the umbrella key set (the union across all three
 * modes), since the caller is asking about kind-level support, not a
 * specific mode's variant keys.
 */
export function fieldKindDeclaresKey(kind: FieldKind, key: string): boolean {
	return fieldKindKeySets[kind].has(key);
}

/**
 * Resolve a repeat key set from a (possibly-unknown) `repeat_mode` value.
 * Falls back to the umbrella set when the mode is missing or unknown so
 * the caller can still produce a candidate object — the subsequent parse
 * step surfaces an invalid mode as a real validation failure rather than
 * a silent key drop.
 */
function pickRepeatKeySet(mode: unknown): ReadonlySet<string> {
	if (typeof mode === "string" && Object.hasOwn(repeatVariantKeySets, mode)) {
		return repeatVariantKeySets[mode as RepeatMode];
	}
	return fieldKindKeySets.repeat;
}

/** Type guard for container kinds (group, repeat, section). Used wherever "can this
 *  field have children?" is asked — add/move field reducers, tree walkers,
 *  drag-drop validity checks. */
export function isContainer(f: Field): f is ContainerField {
	return fieldRegistry[f.kind].isContainer;
}

/**
 * Whether a kind carries a validation: exactly the kinds whose schema declares
 * `validate`. The validator admits `validate` by it and the XForm emitter
 * writes the constraint, its message and the control's alert by it, so a
 * validation the gate accepts is always the one a device enforces.
 */
export function fieldKindCarriesValidation(kind: FieldKind): boolean {
	return fieldRegistry[kind].carriesValidation;
}

/**
 * Whether a raw kind name (a persisted row's `kind` before the document
 * parses, a mutation's declared kind) names a container. Unknown names are
 * not containers.
 */
export function isContainerKindName(kind: unknown): boolean {
	return (
		typeof kind === "string" &&
		Object.hasOwn(fieldRegistry, kind) &&
		fieldRegistry[kind as FieldKind].isContainer
	);
}

/**
 * The field kinds a given kind can be converted into.
 *
 * Reads directly from `fieldRegistry[kind].convertTargets`, which is the
 * single source of truth for which logical type swaps are supported.
 * Empty array means the kind has no valid conversion targets (the UI
 * disables the convert affordance for those kinds).
 *
 * The UI gates the convert-type menu on this list, and the reducer
 * enforces the same list as a second, authoritative layer — any caller
 * (agent tools, log replay, tests) that tries to dispatch a
 * `convertField` with a destination kind outside this list is rejected
 * rather than silently corrupting state.
 */
export function getConvertibleTypes(kind: FieldKind): readonly FieldKind[] {
	return fieldRegistry[kind].convertTargets;
}

/**
 * Whether a `convertField` from `from` to `to` is representable: either kind
 * lists the other among its conversion targets. The reducer and target
 * admission accept every representable pair, so the undo of every offered
 * conversion (its inverse, `to` back to `from`) replays; the builder's
 * convert menu still offers only `getConvertibleTypes`.
 */
export function isRepresentableConversion(
	from: FieldKind,
	to: FieldKind,
): boolean {
	return (
		getConvertibleTypes(from).includes(to) ||
		getConvertibleTypes(to).includes(from)
	);
}

/**
 * Whether converting `source` into `toKind` must carry a `label` seed on the
 * `convertField` mutation: the destination declares a label and the source
 * has none to keep (a Hidden Value converting back to a question).
 */
export function convertNeedsLabelSeed(
	source: Field,
	toKind: FieldKind,
): boolean {
	return fieldKindDeclaresKey(toKind, "label") && !("label" in source);
}

/**
 * Whether converting `source` into `toKind` must carry a born option
 * seed on the `convertField` mutation: the destination declares an
 * `optionsSource` slot and the source kind
 * has none to transfer. The ONE predicate every batch-building surface
 * (the SA's `editField`, the builder's convert gesture) consults, so
 * the two editors can't drift on when a conversion needs options.
 */
export function convertNeedsOptionSeed(
	source: Field,
	toKind: FieldKind,
): boolean {
	return (
		fieldKindDeclaresKey(toKind, "optionsSource") &&
		!("optionsSource" in source)
	);
}

/**
 * Produce a normalized `Field` of `toKind` seeded from `source`.
 *
 * Reconciliation rules — applied in this order:
 *   1. Start with `{ ...source, kind: toKind }` as the candidate shape.
 *   2. When `toKind === "repeat"` and the source has no `repeat_mode`,
 *      seed `user_controlled` — it's the mode that requires no extra
 *      fields, matches the most common authoring intent (group→repeat),
 *      and lets the user pick a different mode after conversion if
 *      needed.
 *   3. Filter the candidate to the destination kind's known keys via
 *      `pickFieldKeysForKind`, dropping any property the destination
 *      schema doesn't declare (e.g. `validate` when going text→geopoint,
 *      `repeat_mode` when going repeat→group).
 *   4. Validate the filtered candidate against `fieldSchema`. A failure
 *      means the source was missing a key the destination requires
 *      (e.g. converting to a count-bound repeat without `repeat_count`)
 *      — return `undefined`, callers treat that as "abort the
 *      conversion" (reducer logs a warning and no-ops).
 *
 * This function is pure — no side effects, no logging. Callers decide
 * how to handle an `undefined` return (reducer logs and no-ops).
 *
 * **Filter, then validate** — the per-kind key sets (built once from
 * each kind's `ZodObject.shape`) are the single source of truth for
 * which keys each kind accepts. Filtering first means the parse step is
 * a real validation (asserting the picked shape is valid) rather than a
 * tolerant strip. Strict object schemas reject unknown keys outright,
 * so filtering is the explicit alternative.
 *
 * The reducer that calls this gates its input on
 * `fieldRegistry[source.kind].convertTargets` first, which rejects
 * structurally destructive cross-paradigm swaps (container ↔ leaf, media
 * ↔ numeric, etc.) that the schema would accept but leave `fieldOrder`
 * or other doc-level invariants corrupted. By the time execution
 * reaches this function the kind pair has already been approved for
 * reconciliation.
 *
 * Special cases:
 *   - `single_select` ↔ `multi_select`: `optionsSource` transfers verbatim.
 *   - `text` ↔ `secret` / `barcode`: no options on any — validate /
 *     relevant / required / hint / default_value carry over (none carries `calculate`; that's a `hidden`-only slot).
 *   - `text` → `single_select`: the select schemas require `optionsSource`
 *     and the source has none, so the caller supplies it via
 *     `seed.optionsSource` (the `convertField` mutation's payload) — a
 *     seedless attempt fails the parse and the reducer no-ops.
 *   - `hidden` → a question kind: the destination requires a label the
 *     source lacks, so the caller supplies it via `seed.label`.
 *   - `text` → `hidden`: label / plainLabel / hint / required / validate
 *     drop (hidden declares none of them); id / relevant / default_value
 *     survive. A result with neither `calculate` nor
 *     `default_value` is a valid hidden value that stays blank.
 *   - `single_select` → `text`: `optionsSource` drops; everything else carries.
 *   - Capture subkinds (image/audio/video/signature/file): identity +
 *     label + hint + required + relevant carry over. The field's uuid
 *     stays, so a `capture-link` write that names it keeps saving a link
 *     to the same file. No `validate` (not in capture schemas today).
 *   - `group` ↔ `repeat`: container; only identity + label + plainLabel
 *     + relevant carry over. A group's `fieldList` drops, since a repeat
 *     declares none. Children are untouched — they stay in `fieldOrder`
 *     under the same parent uuid, which is still a valid container after
 *     the kind swap.
 */
export function reconcileFieldForKind(
	source: Field,
	toKind: FieldKind,
	seed?: { optionsSource?: SelectOptionsSource; label?: ProseTemplate },
): Field | undefined {
	const candidate: Record<string, unknown> = { ...source, kind: toKind };
	if (
		source.kind === "single_select" &&
		toKind === "multi_select" &&
		source.choiceLayout
	) {
		// Both grids share a column count. Only a single answer can finish a page.
		const layout = source.choiceLayout;
		if (layout.kind === "grid")
			candidate.choiceLayout =
				layout.columns === undefined
					? { kind: "grid" }
					: { kind: "grid", columns: layout.columns };
		else if (
			layout.kind === "search" ||
			layout.kind === "advance-on-choice" ||
			layout.kind === "buttons" ||
			(layout.kind === "platforms" &&
				!multiChoiceLayoutSchema.safeParse(layout).success)
		)
			delete candidate.choiceLayout;
	}
	// A label seed fills only a label the source lacks: it exists for a
	// conversion out of a kind with no label (a Hidden Value back to a
	// question), whose destination requires one.
	if (seed?.label !== undefined && !("label" in source)) {
		candidate.label = seed.label;
	}
	// A caller-supplied source WINS over source state: it exists
	// for conversions INTO a select kind from a kind with no optionsSource
	// slot, where the destination schema requires what the source can't
	// carry. The payload arrives with UUIDs already minted (the batch-building
	// layer owns identity), so the reducer stays
	// deterministic for replay.
	if (seed?.optionsSource !== undefined) {
		candidate.optionsSource = seed.optionsSource;
	}
	// Repeat is a discriminated union on `repeat_mode`. When converting
	// FROM a non-repeat kind (most commonly group→repeat), the source
	// has no `repeat_mode` and the union has no default to fall back on.
	// Seeding `user_controlled` BEFORE the key filter ensures
	// `pickFieldKeysForKind` sees the mode and selects the correct
	// per-variant key set.
	if (toKind === "repeat" && candidate.repeat_mode === undefined) {
		candidate.repeat_mode = "user_controlled";
	}
	if (toKind === "barcode" && candidate.keypad === "android-numbers")
		delete candidate.keypad;
	if (
		candidate.captureSource !== undefined &&
		(toKind === "audio") !== (candidate.captureSource === "record-or-choose")
	)
		delete candidate.captureSource;
	// Only a text question owns an Android action. Other supported inputs
	// may still invoke a different question's action. The commit gate checks
	// that no other input is left without its source by this conversion.
	if (
		toKind !== "text" &&
		source.kind === "text" &&
		source.androidApp?.kind === "open-app"
	) {
		delete candidate.androidApp;
	}
	const filtered = pickFieldKeysForKind(candidate, toKind);
	const result = fieldSchema.safeParse(filtered);
	if (!result.success) return undefined;
	const target = result.data;
	// A signature needs its whole control to remain a signing pad. Shared
	// presentation slots from the old photo or recording cannot follow it.
	if (target.kind === "signature") {
		for (const { key } of fieldDisplaySettingsFor(target.kind))
			Reflect.deleteProperty(target, key);
	} else {
		// Choosing a different kind can remove the widget that showed the
		// placeholder, or give the new widget a placeholder the old one hid.
		if (
			"hintPlacement" in target &&
			target.hintPlacement &&
			(target.hintPlacement === "placeholder") !== webShowsHintInEntry(target)
		)
			delete target.hintPlacement;
		// A video can keep a picture's camera-only setting only if its
		// other settings leave that exact native capture mode intact.
		if (
			target.kind === "video" &&
			target.captureSource &&
			hasOtherDisplay(target, "captureSource")
		)
			delete target.captureSource;
	}
	return target;
}

/**
 * Drop the immutable `uuid` + `kind` slots from a field-kind schema and
 * make every remaining key optional as command intent, with stored-optional
 * slots also nullable for clearing — the patch shape for an
 * `updateField` mutation. Identity and discriminant are fixed for the
 * lifetime of a field entity; everything else is mutable. Used once
 * per non-repeat kind plus once per repeat variant in
 * `fieldPatchSchemaByKind`.
 *
 * Optional stored slots encode three patch states:
 *   - absent → leave the property unchanged
 *   - `null` → CLEAR the property (the `updateField` reducer deletes the
 *     key). `null` is the on-the-wire representation of a blank: a patch
 *     value of `undefined` cannot survive JSON serialization
 *     (`JSON.stringify` drops `undefined`-valued keys on both the SSE
 *     wire and the persisted jsonb, and a patch that reduces to empty
 *     is omitted entirely), so a clear-only edit must carry an explicit
 *     `null` to round-trip through the event log.
 *   - a value → set the property
 *
 * The generic carries the source schema's full shape so each call site
 * gets a precisely-typed partial — the per-variant key set survives
 * the projection rather than collapsing to `Record<string, never>`.
 */
function partialOf<
	S extends { uuid: z.ZodType; kind: z.ZodType } & z.ZodRawShape,
>(
	schema: z.ZodObject<S>,
): z.ZodObject<{
	[K in Exclude<keyof S, "uuid" | "kind">]: z.ZodOptional<
		undefined extends z.output<S[K]> ? z.ZodNullable<S[K]> : S[K]
	>;
}> {
	// `S extends { uuid; kind }` guarantees these slots exist; Zod's
	// `omit()` parameter type encodes "every key in `S` must appear in
	// the mask" (`Record<keyof S, never>` for unmasked keys), which the
	// generic constraint can't satisfy structurally. The runtime call
	// is sound, so cast the mask through `unknown`.
	const omitted = schema.omit({
		uuid: true,
		kind: true,
	} as unknown as Parameters<typeof schema.omit>[0]);
	// Only a slot whose stored schema already accepts absence is clearable.
	// Required discriminators and values (notably `id`, `label`, and repeat's
	// `repeat_mode`) are optional as command intent but never nullable.
	const nullableShape = Object.fromEntries(
		Object.entries(omitted.shape).map(([key, value]) => [
			key,
			(value as z.ZodType).validate(undefined)
				? (value as z.ZodType).nullable()
				: value,
		]),
	);
	return z.strictObject(nullableShape).partial() as unknown as z.ZodObject<{
		[K in Exclude<keyof S, "uuid" | "kind">]: z.ZodOptional<
			undefined extends z.output<S[K]> ? z.ZodNullable<S[K]> : S[K]
		>;
	}>;
}

/**
 * Stored field keys that hold an identity no author chooses: a query
 * repeat's `placement`. No edit carries one: `fieldPatchSchemaByKind`
 * omits them from `updateField`'s patch, and `addField`'s payload refuses a
 * field holding one. An `updateField` that leaves them out keeps a held
 * value, and a mode change away from `query_bound` drops it with its variant
 * (`pickFieldKeysForKind`).
 */
export const HELD_FIELD_KEYS = ["placement", "heldStartingValue"] as const;
export type HeldFieldKey = (typeof HELD_FIELD_KEYS)[number];

/** Whether a field-shaped value holds a key in {@link HELD_FIELD_KEYS}. */
export function fieldHoldsHeldKey(field: object): boolean {
	return HELD_FIELD_KEYS.some((key) => Object.hasOwn(field, key));
}

/**
 * Per-kind partial-patch schemas, keyed by `FieldKind`.
 *
 * Each entry validates the `patch` slot of a kind-discriminated
 * `updateField` mutation: any subset of the kind's schema-declared
 * properties, with `uuid` and `kind` forbidden (identity and
 * discriminant are immutable for the lifetime of a field entity).
 * The reducer reads `mut.targetKind` to pick the matching schema —
 * a patch with a key the target kind doesn't declare is rejected at
 * compile time by the discriminated `UpdateFieldMutation` shape, and
 * the runtime parse here is a defense-in-depth check on event-log
 * replay where the producer might be a different version of the app.
 *
 * Repeat is the one kind whose schema is a `discriminatedUnion` over
 * `repeat_mode`; we union the three variants' partial shapes so a
 * patch can carry any mode-specific key (`repeat_count`,
 * `data_source`) alongside the optional `repeat_mode` discriminator.
 * The query-bound partial omits `HELD_FIELD_KEYS`.
 * The reducer merges the patch onto the existing repeat field and
 * lets the full `fieldSchema.safeParse` enforce mode-vs-keys
 * coherence (a patch that switches mode without supplying the new
 * mode's required keys surfaces as a parse failure rather than a
 * stray-key drop).
 */
export const fieldPatchSchemaByKind = {
	text: partialOf(textFieldSchema),
	int: partialOf(intFieldSchema.omit({ heldStartingValue: true })),
	decimal: partialOf(decimalFieldSchema),
	date: partialOf(dateFieldSchema),
	time: partialOf(timeFieldSchema),
	datetime: partialOf(datetimeFieldSchema),
	single_select: partialOf(singleSelectFieldSchema),
	multi_select: partialOf(multiSelectFieldSchema),
	geopoint: partialOf(geopointFieldSchema),
	image: partialOf(imageFieldSchema),
	audio: partialOf(audioFieldSchema),
	video: partialOf(videoFieldSchema),
	file: partialOf(fileFieldSchema),
	barcode: partialOf(barcodeFieldSchema),
	signature: partialOf(signatureFieldSchema),
	label: partialOf(labelFieldSchema),
	hidden: partialOf(hiddenFieldSchema),
	case_change: partialOf(caseChangeFieldSchema),
	connect_activity: partialOf(connectActivityFieldSchema).extend({
		activity: connectActivityFieldSchema.shape.activity.optional(),
	}),
	secret: partialOf(secretFieldSchema),
	group: partialOf(groupFieldSchema),
	section: partialOf(sectionFieldSchema),
	repeat: z.union([
		partialOf(userControlledRepeatSchema),
		partialOf(countBoundRepeatSchema),
		partialOf(queryBoundRepeatSchema.omit({ placement: true })),
	]),
} as const satisfies { [K in FieldKind]: z.ZodType };

/**
 * Type-level shape of an `updateField` mutation's `patch` slot for a
 * field of kind `K` — the mutable, schema-declared properties of the
 * variant minus the immutable identity (`uuid`) and discriminant
 * (`kind`). Pairs with `fieldPatchSchemaByKind` (the runtime Zod
 * schema for the same shape).
 *
 * Every property is optional as command intent. `null` is admitted only for a
 * stored-optional property, where it clears the slot. Required stored values
 * and discriminators are non-nullable even though their patch key may be
 * omitted.
 *
 * Distributes over a wider `K` to give a union of per-variant
 * partials, so callers can write `FieldPatchFor<F["kind"]>` against
 * a generic field whose kind is narrowed downstream.
 */
export type FieldPatchFor<K extends FieldKind> = {
	[P in keyof PatchableField<K>]?: undefined extends PatchableField<K>[P]
		? PatchableField<K>[P] | null
		: PatchableField<K>[P];
};
type PatchableField<K extends FieldKind> = Omit<
	Extract<Field, { kind: K }>,
	"uuid" | "kind" | HeldFieldKey
>;

export type { SelectOption } from "./base";
// Re-export the shared option shape (used by single_select + multi_select,
// and by the SA tool schema generator for the `options` field on select tools).
export {
	DEFAULT_SELECT_OPTIONS,
	isMintedSelectOptionPlaceholder,
	mintSelectOptionPlaceholder,
	selectOptionSchema,
} from "./base";
export {
	type AvailableCasesOptionsSource,
	availableCasePropertyMatchSchema,
	availableCasesOptionsSourceSchema,
	type CaseOptionsSource,
	caseOptionsSourceSchema,
	choiceSourceExpressions,
	type DeviceCaseOptionsSource,
	type InlineOptionsSource,
	inlineOptionsSourceSchema,
	isDeviceCaseOptionsSource,
	optionsSourceFilter,
	type QueriedOptionsSource,
	queriedOptionsSourceSchema,
	type SelectOptionsSource,
	selectOptionsSourceSchema,
} from "./selectOptionsSource";
// Re-export individual kind types for downstream switch blocks.
export type {
	AudioField,
	BarcodeField,
	CaseChangeField,
	ConnectActivityField,
	CountBoundRepeatField,
	DateField,
	DatetimeField,
	DecimalField,
	FileField,
	GeopointField,
	GroupField,
	HiddenField,
	ImageField,
	IntField,
	LabelField,
	MultiSelectField,
	QueryBoundRepeatField,
	RepeatField,
	SecretField,
	SectionField,
	SignatureField,
	SingleSelectField,
	TextField,
	TimeField,
	UserControlledRepeatField,
	VideoField,
};
export { groupBornFieldList, imageDimensionSchema, TEXT_KEYPADS };
