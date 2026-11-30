import { singleChoiceLayoutSchema } from "@/lib/domain/choicePresentation";
import { androidAppAnswerSchema } from "@/lib/domain/fields/androidApp";
import { connectActivitySchema } from "@/lib/domain/fields/connectActivity";
import {
	availableCasesOptionsSourceSchema,
	queriedOptionsSourceSchema,
	caseOptionsSourceSchema as storedCaseOptionsSourceSchema,
} from "@/lib/domain/fields/selectOptionsSource";
import { displaySchemas } from "@/lib/domain/questionDisplaySchemas";

const caseOptionsSourceSchema = storedCaseOptionsSourceSchema.extend({
	labelProperty:
		storedCaseOptionsSourceSchema.shape.labelProperty.default("case_name"),
});

// Generates the SA's field-mutation tool inputs directly from the domain's
// `fieldRegistry` + per-kind Zod schemas.
//
// ## One flat shape per tool, kind-gated by refinement
//
// Both field-mutation tools (the addFields item, the editField patch) take
// ONE flat object: every slot is stated once, and `kind` is a described
// enum. Which slots a kind may carry is enforced by a `superRefine` over
// `fieldKindDeclaresKey` — `calculate` on a `single_select`, `options` on a
// `hidden`, are rejected at the tool boundary with a message naming a fix
// the model can express (leave the slot out / pass null), never silently
// dropped or assembled into a broken field. A per-kind
// `discriminatedUnion` would encode the same law structurally, but it
// restates every shared slot's documentation on each of the 19 arms — tens
// of thousands of schema tokens per request, on every request, for
// identical rejection behavior. The refinement carries the law; the docs
// appear once.
//
// ## Omission keeps, null clears
//
// Tool calls run non-strict (`strict: false` in the SA wrappers), so the
// model omits any slot it isn't touching. On the ADD item, `null` is the
// same as omission — "nothing here" — collapsed to absence by the
// pipeline (`stripEmpty`). On the EDIT patch the two differ: an omitted
// slot keeps its current value; an explicit `null` CLEARS it (the
// reducer deletes the key). Slots that cannot be cleared (`id`, `kind`,
// `repeat` — a repeat always has a mode) are not nullable on the edit
// patch, so a stray null there is a parse rejection, never a wipe. The
// prompt and every slot description teach the same contract.
//
// ## Label policy
//
// `label` is one nullable slot; the kind policy makes it behave per kind:
// required + non-empty on every visible kind, anything on the containers
// (`group` / `repeat` — null/""/absent = transparent / titleless, and
// `contentProcessing.stripEmpty()` collapses the `""` to absence), and
// rejected on `hidden` (which declares no label). No `""` sentinel exists
// on the tool surface. Case-writing fields (`caseWrite` set) are the
// one exemption from the label/options floors: those slots inherit from
// the field's catalog record (`applyDefaults` seeds them after parse), so
// omitting them is the normal, instructed shape — stated values are
// overrides.
//
// ## Vocabulary
//
// The SA speaks domain vocabulary end-to-end: `kind`, `validate`,
// `validate_msg`. There is no translation layer between the LLM and the
// mutation reducer — tool args flow straight through. The tool-owned
// keys are `caseWrite`, which a field does not store: the tools plan it,
// with its `via` and `onlyIfChanged`, into the form's case operations;
// and the display flags `field_list`, `plain_label` (on a field and on a
// choice) and `plain_help`, booleans the pipeline turns into the stored
// `fieldList: true` / `plainLabel: true` / `plainHelp: true` or their
// absence. `keypad` is the stored key under its own name.
// CommCare wire terms live only at the emission boundary in
// `lib/commcare/` (XForm output). The domain never round-trips
// through a wire shape.
//
// ## Per-kind docs
//
// Kind choices come from the domain inventory. Focused authoring guidance
// describes their behavior when an agent needs it.

import { z } from "zod";
import type { FieldKind } from "@/lib/domain";
import {
	authoredCasePropertyNameSchema,
	fieldDisplaySettingsFor,
	fieldKindDeclaresKey,
	fieldKinds,
	fieldPatchSchemaByKind,
	fieldRegistry,
	formLogicSchema,
	imageDimensionSchema,
	isCaptureFieldKind,
	lookupOptionsSourceSchema,
	proseTemplateSchema,
	selectOptionValueSchema,
	TEXT_KEYPADS,
	uuidSchema,
} from "@/lib/domain";
import { HIDDEN_ANSWER_TYPES } from "@/lib/domain/fields/hidden";
import { rowTimingSchema } from "@/lib/domain/queryRepeatPlacement";
import {
	caseWriteViaInputSchema,
	linkedRecordWriteInput,
} from "./tools/case-operations/shared";

function makeKindEnum(kinds: readonly FieldKind[]) {
	return z
		.enum(kinds as readonly [FieldKind, ...FieldKind[]])
		.describe(
			"Field type. Choose the most specific type for the answer being collected.",
		);
}

// ── Per-property descriptions (SA-facing docstrings) ─────────────────
//
// These descriptions live in this file — they're LLM-facing guidance
// for tool arguments, not domain-layer metadata. The domain's Zod
// schemas describe the INTERNAL shape (which optional/required),
// whereas these strings describe the EXTERNAL LLM contract (how to
// fill each slot, when to use sentinels, hashtag reference rules, etc.).
//
// Field names here are the domain names (`validate`, `caseWrite`,
// …). If we ever flip to per-type tools (one schema per kind), these
// strings still apply — they carry the per-property guidance, not the
// per-kind shape.

/** What the model needs to place a Connect activity, the one rule that admits a
 *  delivery in each row a worker adds among it (`connectRecipientRule.ts`). */
const CONNECT_ACTIVITY_DOC =
	"The Connect activity this position submits. Replacing an activity replaces all of its settings. A delivery value left out submits empty text. A delivery inside a repeat the worker adds rows to needs each row to ask for a person or place ID no other row repeats: a required text question in that row, with no condition or default, whose validate expr is string-length(join('|', #form/<repeat>[true()]/<id>)) = string-length(join('|', distinct-values(#form/<repeat>[true()]/<id>))), and the delivery's entityId ../../../<id>, read from the delivery's own value.";

const FIELD_DOCS = {
	id: "Question identifier: lowercase words joined by underscores, starting with a letter and never with XML. Not one of meta, case, registration, script, instance, bind, parsererror. Independent of its saved record property.",
	label: "Visible wording. Empty labels hide group chrome or repeat titles.",
	hint: "Short guidance below the question.",
	help: "Longer guidance opened on demand.",
	extended_hint: "Alternate hint shown in place of the ordinary hint.",
	extended_help:
		"Alternate help shown in Web Apps. Android uses it when Format text is off for the help.",
	extended_validate_msg:
		"Alternate message shown when this question's validation fails.",
	extended_text:
		"Text shown in place of the label where the label shows exactly as typed (plain_label, or a form with plain_text). Android also reads it aloud where the worker turned text to speech on and the question has no spoken_text. A formatted label shows itself instead. null removes it.",
	qr_code:
		"Text Android draws as a QR code beside the question, in place of the label's image. Web Apps shows no QR code. null removes it.",
	spoken_text:
		"Text Android reads aloud from a speaker button beside the question, when the label has no audio. Web Apps shows no speaker button. null removes it.",
	required: "Require an answer when this condition holds.",
	validate: "Answer validation; . refers to this question's value.",
	validate_msg: "Explanation shown when validation fails.",
	relevant:
		"Include this field when the condition holds. Non-relevant answers are omitted from submission and can read as blank. Use a hidden field for a value that needs no visible question.",
	calculate: "A hidden value that updates as its dependencies change.",
	default_value:
		"Starting value evaluated when the form opens. Use calculate for a value that should keep updating.",
	optionsSource:
		"Inline choices, a Project data table, or cases available to the worker. Cases save exact record IDs. labelProperty defaults to case_name. sortProperty orders choices by a property of the chosen case type. Omit filter for every available record of the declared type, including closed records. In a case filter #row reads the candidate and #case reads the form’s selected record. A single-select can use available-cases to show all case types restored for the worker, with optional labelProperty and sortProperty. Set status to open or closed to show only cases with that status. The answer is an exact ID without a named case type. Use propertyMatch with a case property name and its exact stored text to narrow choices across case types. Set alternateText for a second stored value and alternateProperty when it belongs to a different property. Set requireBoth to true with both values and different properties when both comparisons must match.",
	caseWrite:
		"Save this answer to a case property. The module's case type saves it to this form's case, and with via to a case above it; a declared child type saves it to a new child case, which needs a question saving its case_name; commcare-user saves it to the worker's own record. A capture saves a link to its file. A value replaces every place this question saves to, and null stops it saving anywhere; when it saves to several places, change them with updateCaseOperation instead. On a follow-up or close form that opens one case, a question saving to this form's case is given a default_value reading that case's value, which you can replace or remove. Use recordName for the case's name.",
	field_list:
		"Groups only. true shows the group's questions together on one screen on Android; false shows one per screen. Web Apps shows the whole form on one page either way. A new group with a label starts at true unless it holds a repeat whose rows the worker adds, which can't share a screen; leave it out to take that. On an edit, null is false.",
	plain_label:
		"true shows the label exactly as typed, so *, #, numbered lines and links stay as written instead of formatting. Labels are formatted as Markdown by default; false or null returns the label to Markdown. A help text takes plain_help the same way; a hint and a validation message have no such setting.",
	plain_help:
		"true shows the help text exactly as typed on Android. Web Apps formats every help text either way. false or null returns it to Markdown.",
	answerType:
		"Hidden questions only. Choose the type of answer an assignment holds. Omit to infer it, or use null to return to automatic.",
	maxDimension:
		"Image questions only. Longest side in pixels for JPEG and PNG photos on Android. Web Apps keeps the original file. Leave out for no change, or set null to keep original size.",
	keypad:
		'Text, password and barcode questions. "android-numbers" limits the keypad to Android on text or password questions. "numbers" gives the worker a number keypad and keeps the answer as text, for a phone number or an ID that may start with 0 or +. Use int or decimal for a quantity. null returns the full keyboard.',
	repeat_mode:
		"Worker-added rows, a number of rows from a whole-number question or expression, or one row per case a query finds. Counts grow live during entry; lowering a count keeps created rows, answers and case operations. A query's rows are set when the form opens where the repeat has no condition of its own, its query reads no answer, it sits in no other repeat and no group around it shows on a condition that can change during entry; otherwise its rows follow the query as answers change, each row keeping its place. Once published, a query repeat keeps that choice, and an edit that would change it says so in identityMoves.",
	repeat_count:
		"Row count for a count-bound repeat: a whole number, from an integer question, a single choice whose values are whole numbers, a hidden value calculated as a whole number, or a formula such as int(#form/size div 2).",
	ids_query:
		"Query returning record IDs. In a hidden field directly inside each row, current()/../@id reads that row’s retained record ID.",
} as const satisfies Record<string, string>;

// ── Reusable Zod field primitives ───────────────────────────────────
//
// Each generic helper returns a fresh Zod schema — never share an instance
// across multiple generator outputs, because downstream consumers
// (e.g. `z.toJSONSchema`) mutate the Zod node's internal cache and a
// shared instance can leak that cache between tools. The one deliberate
// exception is `projectedOptionsSourceSchema`: its machine contract must be one
// exported schema/type across all four field writers, and it is materialized
// once alongside the generated schemas in `toolSchemas.ts`.

const idField = () => z.string().describe(FIELD_DOCS.id);

const fieldUuidField = () =>
	uuidSchema
		.optional()
		.describe(
			"Stable field UUID. Required when another item in this call references this field; otherwise omit to let Nova mint it.",
		);

// Topology is identity-addressed. A same-call parent must be predeclared and
// appear earlier in the list; null/omission means the form root.
const parentUuidField = () =>
	uuidSchema
		.nullable()
		.optional()
		.describe(
			"Stable UUID of the parent group, repeat, or section. Pass null to insert at the form root. A parent created in this call must declare fieldUuid and appear earlier.",
		);

// `label` is nullable on the shape; the kind policy (see the builders
// below) requires a real, non-empty label on every visible kind and
// rejects one on `hidden`. The containers (`group` / `repeat`) accept
// null/""/absent — `stripEmpty` collapses the "" to absent before
// assembly.
const labelField = () =>
	proseTemplateSchema.nullable().optional().describe(FIELD_DOCS.label);

// Optional shape primitives — all NULLABLE, shared by BOTH tool surfaces
// (the shapes are identical; only the null semantics differ, and those
// live in the pipeline/reducer, not the shape): on the add path `null`
// reads exactly like omission ("nothing here"; the pipeline collapses it
// to absence via `stripEmpty`), so arbitrary MCP callers and stray nulls
// are harmless; on the edit patch `null` CLEARS the slot (the reducer
// deletes the key) and omission keeps the current value. `validate` and
// `repeat` are nested objects that group related config (expr+msg,
// mode+count/ids_query) into one field each, keeping the item shape flat
// and easy for the SA to fill.
const requiredField = () =>
	formLogicSchema.nullable().optional().describe(FIELD_DOCS.required);
const hintField = () =>
	proseTemplateSchema.nullable().optional().describe(FIELD_DOCS.hint);
const helpField = () =>
	proseTemplateSchema.nullable().optional().describe(FIELD_DOCS.help);
const labelTextFields = () => ({
	extended_text: proseTemplateSchema
		.nullable()
		.optional()
		.describe(FIELD_DOCS.extended_text),
	qr_code: proseTemplateSchema
		.nullable()
		.optional()
		.describe(FIELD_DOCS.qr_code),
	spoken_text: proseTemplateSchema
		.nullable()
		.optional()
		.describe(FIELD_DOCS.spoken_text),
});
const relevantField = () =>
	formLogicSchema.nullable().optional().describe(FIELD_DOCS.relevant);
const questionLockField = () =>
	z
		.boolean()
		.nullable()
		.optional()
		.describe(
			"Protect this question against changes in the CommCare HQ form designer. An authorized Nova editor may still edit it. The destination project space must support question locking.",
		);
const namespaceField = () =>
	z
		.string()
		.min(1)
		.nullable()
		.optional()
		.describe(
			"A Hidden Value may use a separate namespace that a receiving service expects. Leave it out to inherit the form namespace. On an edit, null restores inheritance.",
		);
const calculateField = () =>
	formLogicSchema.nullable().optional().describe(FIELD_DOCS.calculate);
const defaultValueField = () =>
	formLogicSchema.nullable().optional().describe(FIELD_DOCS.default_value);
const fieldListField = () =>
	z.boolean().nullable().optional().describe(FIELD_DOCS.field_list);
const plainLabelField = () =>
	z.boolean().nullable().optional().describe(FIELD_DOCS.plain_label);
const plainHelpField = () =>
	z.boolean().nullable().optional().describe(FIELD_DOCS.plain_help);
const hiddenAnswerTypeField = () =>
	z
		.enum(HIDDEN_ANSWER_TYPES)
		.nullable()
		.optional()
		.describe(FIELD_DOCS.answerType);

const confirmationField = () =>
	z
		.boolean()
		.nullable()
		.optional()
		.describe(
			"On a label, show a confirmation checkbox on Android. Web Apps confirms the message when the worker submits.",
		);
const androidAppField = () =>
	androidAppAnswerSchema
		.nullable()
		.optional()
		.describe(
			"Open an Android app to answer a text question, or use another question's app on a text, integer, decimal, date, time, date-and-time, barcode or location question. With open-app, action is the external action ID, send maps names to form expressions, and receive maps returned names to questions in this form. A result can fill more than one question. With use-question, question names the text question that opens the app. The app must run on Android. null removes the interaction.",
		);
const keypadField = () =>
	z.enum(TEXT_KEYPADS).nullable().optional().describe(FIELD_DOCS.keypad);
/**
 * The exact machine-authored inline-option projection.
 *
 * Persisted options carry `{ uuid, value, label, media?, plainLabel? }`, but
 * machine writers deliberately get only
 * `{ optionUuid?, value, label, plain_label? }`:
 * `optionUuid` is the creation/preservation handle, while `uuid`, `media`,
 * and every historical alias are unknown-key rejections. Dedicated media
 * tools remain the sole owner of option media.
 */
export const projectedSelectOptionSchema = z.strictObject({
	optionUuid: uuidSchema
		.optional()
		.describe(
			"Stable UUID for this option. Supply it when preserving an existing option or when another same-call value refers to it; otherwise Nova mints it.",
		),
	value: selectOptionValueSchema,
	label: proseTemplateSchema.describe(
		"What people read for this choice. Put the wording here, never in `value`.",
	),
	extended_text: proseTemplateSchema
		.nullable()
		.optional()
		.describe(
			"Alternate wording on platforms that read a choice's extended text. Omit to keep it on an existing choice. Null clears it.",
		),
	plain_label: z
		.boolean()
		.optional()
		.describe(
			"true shows this choice exactly as typed on Android, without Markdown formatting. Web Apps formats every choice either way.",
		),
});

/**
 * One canonical projected select-source contract shared by add_fields,
 * edit_field and set_field_options_source. The lookup arm is the stored
 * canonical identity shape; no table/column UUID aliases are admitted.
 */
export const projectedOptionsSourceSchema = z
	.discriminatedUnion("kind", [
		z.strictObject({
			kind: z.literal("inline"),
			options: z.array(projectedSelectOptionSchema).min(1),
		}),
		lookupOptionsSourceSchema,
		caseOptionsSourceSchema,
		availableCasesOptionsSourceSchema,
		queriedOptionsSourceSchema,
	])
	.describe(FIELD_DOCS.optionsSource);

export type ProjectedOptionsSource = z.infer<
	typeof projectedOptionsSourceSchema
>;

const optionsSourceField = () => projectedOptionsSourceSchema;

// Nested-object factories — return the bare object so callers wrap it
// with `.optional()` (add tools) or `.nullable().optional()` (edit
// patch). The "never share an instance across generator outputs" rule
// applies: each call returns a fresh schema so downstream JSON-schema
// generation (which mutates Zod node caches) doesn't leak between tools.
const validateConfigField = () =>
	z
		.object({
			expr: formLogicSchema.describe(FIELD_DOCS.validate),
			msg: proseTemplateSchema.optional().describe(FIELD_DOCS.validate_msg),
		})
		.describe(
			"Validation config. `expr` is the XPath that must hold true; " +
				"`msg` is the error message shown when it doesn't. Omit the " +
				"object entirely to skip validation.",
		);

/**
 * Where a question's answer is saved: a case type and a property, with the
 * links `via` walks to a case above this form's case and whether it saves
 * only a changed answer. A field stores no destination of its own; the tool
 * plans this into the form's case operations
 * (`lib/doc/fieldCaseWriteMutations.ts::planFieldCaseWrite`), which refuses
 * a `via` or `onlyIfChanged` a form can't hold, and a capture's write is the
 * link to its file. `commcare-user` names the worker's own record, so the
 * case type is any nonblank name and the planner says which destinations a
 * form has. `via` is the case change tools' own schema.
 */
export const fieldCaseWriteInputSchema = z.strictObject({
	fromLinkedRecord: linkedRecordWriteInput,
	caseType: z.string().min(1, "Case type must not be empty."),
	property: authoredCasePropertyNameSchema,
	via: caseWriteViaInputSchema
		.optional()
		.describe(
			'Save to a case above this form\'s case instead, one link identifier per step, such as [{"identifier":"parent"}]; caseType is then the type it reaches, or the starting type when fromLinkedRecord is true. Only on a follow-up or close form.',
		),
	onlyIfChanged: z
		.literal(true)
		.optional()
		.describe(
			"Save only when the answer differs from the case's value; on a case the form creates, and on an owner_id, only a non-blank answer. Not on a new case's case_name, and refused where CommCare HQ keeps the change in Save to Case.",
		),
});
export type FieldCaseWriteInput = z.infer<typeof fieldCaseWriteInputSchema>;

const caseWriteField = () =>
	fieldCaseWriteInputSchema
		.nullable()
		.optional()
		.describe(FIELD_DOCS.caseWrite);

/**
 * A message can submit an answer like any other leaf. Case placement decides
 * which editable location can save it.
 */
function kindSavesAnswer(kind: FieldKind): boolean {
	return !fieldRegistry[kind].isContainer;
}

/**
 * Refuse `field_list` on a kind other than a group, `plain_label` on a kind
 * whose label takes none (a hidden field has no label), and `plain_help` on a
 * kind with no help text. `present` says whether the call states the slot: on
 * the add item null is no value, on the edit patch null clears, so each
 * caller tests presence its own way.
 */
function gateDisplayFlags(
	ctx: z.RefinementCtx,
	kind: FieldKind,
	present: {
		readonly fieldList: boolean;
		readonly plainLabel: boolean;
		readonly plainHelp: boolean;
	},
): void {
	if (present.fieldList && kind !== "group") {
		ctx.addIssue({
			code: "custom",
			path: ["field_list"],
			message: `kind "${kind}" carries no field_list, so leave it out.`,
		});
	}
	if (present.plainLabel && !fieldKindDeclaresKey(kind, "plainLabel")) {
		ctx.addIssue({
			code: "custom",
			path: ["plain_label"],
			message: `kind "${kind}" carries no label, so leave plain_label out.`,
		});
	}
	if (present.plainHelp && !fieldKindDeclaresKey(kind, "plainHelp")) {
		ctx.addIssue({
			code: "custom",
			path: ["plain_help"],
			message: `kind "${kind}" carries no help text, so leave plain_help out.`,
		});
	}
}

// ── Flat tool inputs, kind-gated by refinement ───────────────────────
//
// Each field-mutation tool's input is ONE strict object whose slots
// appear once, `superRefine`d against `fieldKindDeclaresKey`: a property
// the kind doesn't declare — `calculate` on a `single_select`, `options`
// on `hidden`, `hint` on `repeat` — rejects at the tool-call boundary
// with a message naming the expressible fix (leave it out / pass null),
// exactly the "wrong property for this kind" gate a per-kind union would
// impose structurally, at a fraction of the schema size. The inferred
// type of the add item IS the `FlatField` processing shape the pipeline
// (`stripEmpty` / `applyDefaults` / `flatFieldToField`) types against —
// tool input and processing shape are one.

/**
 * Repeat config for the `repeat` arm — discriminated on `mode` so a
 * `count_bound` without `count` (or `query_bound` without `ids_query`) is a
 * tool-input rejection, not a downstream assembly failure.
 */
function repeatConfigDiscriminated() {
	return z
		.discriminatedUnion("mode", [
			z
				.object({ mode: z.literal("user_controlled") })
				.describe("User adds/removes instances during form fill."),
			z
				.object({
					mode: z.literal("count_bound"),
					count: formLogicSchema.describe(FIELD_DOCS.repeat_count),
				})
				.describe(
					"The count must be a whole number: an integer question, a single choice whose values are whole numbers, a hidden value whose calculation is a whole number, or an expression wrapped in int(...). The count is live: raising it adds rows; lowering it keeps the rows already made, with their answers and case operations. Use user_controlled for rows the worker adds freely.",
				),
			z
				.object({
					mode: z.literal("query_bound"),
					ids_query: formLogicSchema.describe(FIELD_DOCS.ids_query),
					when: rowTimingSchema
						.nullable()
						.optional()
						.describe(
							"When to choose the rows. on-open keeps the records found as the form opens. as-answers-change follows the query during entry. Omit to keep the current timing.",
						),
				})
				.describe("One row per case the query finds; provide ids_query."),
		])
		.describe(FIELD_DOCS.repeat_mode);
}

/**
 * Slots whose presence is gated per kind through `fieldKindDeclaresKey`.
 * `id` / `kind` / `fieldUuid` / `parentUuid` are tool-level, and
 * `repeat` is gated on `kind === "repeat"` directly — the domain flattens
 * its config into `repeat_mode`/`repeat_count`/`data_source`, so there is
 * no single declared key to ask the registry about.
 */
const ADD_GATED_KEYS = [
	"inputWidth",
	"addressLookup",
	"sendTopics",
	"receiveFrom",
	"hintPlacement",
	"scanOnOpen",
	"canEditScan",
	"calendar",
	"clock",
	"locationPicker",
	"captureSource",
	"overlaySize",
	"recorder",
	"pauseRecording",
	"selectableText",
	"banner",
	"compact",
	"collapse",
	"border",
	"itemsPerRow",
	"repeatsPerRow",
	"textAlignment",
	"webSignature",
	"choiceLayout",
	"label",
	"extended_text",
	"extended_hint",
	"extended_help",
	"extended_validate_msg",
	"qr_code",
	"spoken_text",
	"hint",
	"help",
	"required",
	"relevant",
	"validate",
	"calculate",
	"answerNamespace",
	"default_value",
	"addFirstLabel",
	"addLabel",
	"optionsSource",
	"keypad",
	"answerType",
	"askForConfirmation",
	"maxDimension",
	"activity",
	"androidApp",
] as const;

const EDIT_GATED_KEYS = ADD_GATED_KEYS;

function undeclaredSlotIssue(
	ctx: z.RefinementCtx,
	kind: FieldKind,
	key: string,
): void {
	ctx.addIssue({
		code: "custom",
		path: [key],
		message: `kind "${kind}" carries no \`${key}\` slot — leave ${key} out.`,
	});
}

/** Reject a `repeat` config on any non-repeat kind. */
function gateRepeatSlot(
	ctx: z.RefinementCtx,
	kind: FieldKind,
	repeat: unknown,
): void {
	if (kind !== "repeat" && repeat != null) {
		ctx.addIssue({
			code: "custom",
			path: ["repeat"],
			message: `only kind "repeat" carries a \`repeat\` config — leave it out.`,
		});
	}
}

/**
 * The `addFields` item shape. Each item carries an optional stable `fieldUuid`
 * plus a `parentUuid`, so same-call construction uses the final identity
 * vocabulary. The kind policy enforces per-kind requiredness the
 * flat shape can't state: a non-empty `label` on every visible kind, ≥1
 * `options` on the selects (case-bound fields exempt from both floors —
 * their catalog record seeds canonical label and choice catalog), a `repeat`
 * config on `repeat` —
 * and rejects any slot the kind doesn't declare.
 */
/** Shared add and edit surface for Worker display. A null on an edit clears the setting. */
function questionDisplayFields() {
	return {
		inputWidth: displaySchemas.inputWidth
			.nullable()
			.optional()
			.describe(
				"Width of a Web Apps entry box. Short also changes the keyboard action for a text or number question on Android.",
			),
		addressLookup: displaySchemas.addressLookup
			.nullable()
			.optional()
			.describe(
				"Search for an address in Web Apps and save the one the worker chooses. Web Apps runs it only where the project space has advanced case search and the Geocoder plan feature, which publishing checks and asks to confirm; elsewhere the question saves Not Supported by Web Entry. Android workers type the answer.",
			),
		sendTopics: displaySchemas.sendTopics
			.nullable()
			.optional()
			.describe(
				"Names of channels that receive updates from the Web Apps address or attachment question, in delivery order.",
			),
		receiveFrom: displaySchemas.receiveFrom
			.nullable()
			.optional()
			.describe(
				"Fill this answer when an address or attachment on the same Web Apps form sends that channel and returned field. For attachments use filename.",
			),
		hintPlacement: displaySchemas.hintPlacement
			.nullable()
			.optional()
			.describe(
				"Placeholder shows the hint inside an empty entry box: on a text, barcode, integer or decimal question, a password with the number keypad, or a dropdown or search-box choice. On any other question, hidden-on-web hides the Web Apps hint. Android keeps its ordinary hint.",
			),
		scanOnOpen: displaySchemas.scanOnOpen
			.nullable()
			.optional()
			.describe(
				"Open the Android scanner when the worker reaches an unanswered barcode question.",
			),
		canEditScan: displaySchemas.canEditScan
			.nullable()
			.optional()
			.describe("Allow the worker to change a scanned barcode on Android."),
		calendar: displaySchemas.calendar
			.nullable()
			.optional()
			.describe(
				"Calendar workers use to choose a date. Each choice stores a civil date. The Nepali and alternate Gregorian calendars apply on Android.",
			),
		clock: displaySchemas.clock
			.nullable()
			.optional()
			.describe(
				"Use a 12-hour clock in Web Apps. Android uses the phone setting.",
			),
		locationPicker: displaySchemas.locationPicker
			.nullable()
			.optional()
			.describe("Open the map to choose a location on Android."),
		captureSource: displaySchemas.captureSource
			.nullable()
			.optional()
			.describe(
				"On Android, camera takes a picture or video, face-camera frames and crops a face on an image question, and record-or-choose lets the worker record or attach audio. Web Apps attaches a file.",
			),
		overlaySize: displaySchemas.overlaySize
			.nullable()
			.optional()
			.describe("Show a small overlay when taking a picture on Android."),
		recorder: displaySchemas.recorder
			.nullable()
			.optional()
			.describe("Use the classic Android audio recorder."),
		pauseRecording: displaySchemas.pauseRecording
			.nullable()
			.optional()
			.describe(
				"Allow the worker to pause and resume a recording on supported Android phones.",
			),
		selectableText: displaySchemas.selectableText
			.nullable()
			.optional()
			.describe("Let Android workers select and copy text from this label."),
		banner: displaySchemas.banner
			.nullable()
			.optional()
			.describe(
				"Show question text in a colored Android banner. Hidden applies only to a label.",
			),
		compact: displaySchemas.compact
			.nullable()
			.optional()
			.describe(
				"On Android, show each question in this group with its label beside its answer. Android still shows one question per screen.",
			),
		collapse: displaySchemas.collapse
			.nullable()
			.optional()
			.describe(
				"Let workers open and close this named group in Web Apps, starting in the chosen state.",
			),
		border: displaySchemas.border
			.nullable()
			.optional()
			.describe("Draw a border around the group in Web Apps."),
		itemsPerRow: displaySchemas.itemsPerRow
			.nullable()
			.optional()
			.describe(
				"Desired number of questions across a Web Apps row, as whole decimal digits.",
			),
		repeatsPerRow: displaySchemas.repeatsPerRow
			.nullable()
			.optional()
			.describe(
				"Desired number of immediate repeat entries per Web Apps row, as whole decimal digits.",
			),
		textAlignment: displaySchemas.textAlignment
			.nullable()
			.optional()
			.describe("Align question text in Web Apps."),
		webSignature: displaySchemas.webSignature
			.nullable()
			.optional()
			.describe(
				"Collect a drawn signature on a Web Apps picture question while keeping the picture control on Android. Requires another compatible display setting.",
			),
		keypad: keypadField(),
		choiceLayout: singleChoiceLayoutSchema
			.nullable()
			.optional()
			.describe(
				"Choice layout. Choose a grid with optional columns, a searchable list, a table row or a dropdown. Single choices may advance on selection. Null restores the ordinary choices.",
			),
	};
}

/** The flat schema sent to tools carries the union of the options. The
 * chosen kind narrows each non-null setting to the same schema Builder uses. */
function checkQuestionDisplay(
	kind: FieldKind,
	values: Readonly<Record<string, unknown>>,
	ctx: z.RefinementCtx,
) {
	if (kind === "repeat") return;
	const shape: Readonly<Record<string, z.ZodType>> =
		fieldPatchSchemaByKind[kind].shape;
	for (const { key, label } of fieldDisplaySettingsFor(kind)) {
		const value = values[key];
		if (value == null) continue;
		const parsed = shape[key].safeParse(value);
		if (!parsed.success)
			ctx.addIssue({
				code: "custom",
				path: [key],
				message: `${label} does not offer this option on a ${fieldRegistry[kind].label} question. Choose a compatible option or clear the setting.`,
			});
	}
}

function buildAddFieldsItemSchema(kinds: readonly FieldKind[]) {
	// Strict, so a key outside the shape is REJECTED at the boundary — the SA
	// is told and retries, rather than the stray key being silently stripped.
	return z
		.strictObject({
			kind: makeKindEnum(kinds),
			id: idField(),
			fieldUuid: fieldUuidField(),
			parentUuid: parentUuidField(),
			label: labelField(),
			plain_label: plainLabelField(),
			...labelTextFields(),
			...questionDisplayFields(),
			answerType: hiddenAnswerTypeField(),
			askForConfirmation: confirmationField(),
			maxDimension: imageDimensionSchema
				.nullable()
				.optional()
				.describe(FIELD_DOCS.maxDimension),
			activity: connectActivitySchema.optional().describe(CONNECT_ACTIVITY_DOC),
			androidApp: androidAppField(),
			hint: hintField(),
			help: helpField(),
			extended_hint: proseTemplateSchema
				.nullable()
				.optional()
				.describe(FIELD_DOCS.extended_hint),
			extended_help: proseTemplateSchema
				.nullable()
				.optional()
				.describe(FIELD_DOCS.extended_help),
			extended_validate_msg: proseTemplateSchema
				.nullable()
				.optional()
				.describe(FIELD_DOCS.extended_validate_msg),
			addFirstLabel: proseTemplateSchema
				.nullable()
				.optional()
				.describe(
					"Button text for adding the first entry in a repeating group.",
				),
			addLabel: proseTemplateSchema
				.nullable()
				.optional()
				.describe(
					"Button text for adding another entry in a repeating group. Also used for the first when no separate text is set.",
				),
			plain_help: plainHelpField(),
			required: requiredField(),
			relevant: relevantField(),
			validate: validateConfigField().nullable().optional(),
			calculate: calculateField(),
			answerNamespace: namespaceField(),
			lockedInHq: questionLockField(),
			default_value: defaultValueField(),
			optionsSource: optionsSourceField().nullable().optional(),
			caseWrite: caseWriteField(),
			field_list: fieldListField(),
			repeat: repeatConfigDiscriminated().nullable().optional(),
		})
		.superRefine((item, ctx) => {
			checkQuestionDisplay(item.kind, item, ctx);
			if (item.kind === "connect_activity" && item.activity === undefined)
				ctx.addIssue({
					code: "custom",
					path: ["activity"],
					message: "Choose the Connect activity this part of the form records.",
				});
			for (const key of ADD_GATED_KEYS) {
				if (item[key] != null && !fieldKindDeclaresKey(item.kind, key)) {
					undeclaredSlotIssue(ctx, item.kind, key);
				}
			}
			if (item.caseWrite != null && !kindSavesAnswer(item.kind)) {
				undeclaredSlotIssue(ctx, item.kind, "caseWrite");
			}
			gateDisplayFlags(ctx, item.kind, {
				fieldList: item.field_list != null,
				plainLabel: item.plain_label != null,
				plainHelp: item.plain_help != null,
			});
			// A case-writing field (`caseWrite` set) INHERITS label /
			// optionsSource / validation / required from its catalog record —
			// `applyDefaults` seeds them after this parse, and the prompt
			// teaches stating those slots only to override. Absence is
			// therefore legal exactly when the field is case-bound; a record
			// gap (a select bound to a property recorded without options)
			// still fails the per-kind assembly parse downstream, naming the
			// offending field.
			// An attachment's destination is a URL property this very write
			// creates, so there is no catalog record to inherit a label from.
			const caseBound =
				item.caseWrite != null && !isCaptureFieldKind(item.kind);
			if (
				fieldKindDeclaresKey(item.kind, "label") &&
				!fieldRegistry[item.kind].isContainer &&
				(item.label == null || item.label.parts.length === 0) &&
				!caseBound
			) {
				ctx.addIssue({
					code: "custom",
					path: ["label"],
					message: `kind "${item.kind}" needs a \`label\` ProseTemplate — the end user reads it.`,
				});
			}
			// Missing optionsSource is fine on a case-bound field (the record's
			// list seeds an inline source). A stated inline arm is already
			// structurally required to carry at least one complete option.
			if (
				fieldKindDeclaresKey(item.kind, "optionsSource") &&
				item.optionsSource == null &&
				!caseBound
			) {
				ctx.addIssue({
					code: "custom",
					path: ["optionsSource"],
					message: `kind "${item.kind}" needs an \`optionsSource\` arm.`,
				});
			}
			if (item.kind === "repeat" && item.repeat == null) {
				ctx.addIssue({
					code: "custom",
					path: ["repeat"],
					message:
						'kind "repeat" needs its `repeat` config — pass at least { mode: "user_controlled" }.',
				});
			}
			gateRepeatSlot(ctx, item.kind, item.repeat);
		});
}

/**
 * The `editField` patch shape. Every clearable key is
 * `.nullable().optional()` — omitted = keep the current value, a value =
 * set, `null` = CLEAR the property. The edit and creation paths expose the
 * same field-content slots; only their null semantics differ.
 *
 * `kind` is REQUIRED: the SA states the field's CURRENT kind to edit in
 * place, or a different convertible kind to convert it. That's what the
 * kind policy validates the patch against — so the SA can't, say, set
 * `calculate` on a `single_select`. The per-kind guide lives on the
 * `addFields` items' `kind`; this one carries the edit framing alone.
 *
 * `id` and `repeat` are NOT nullable: an id can't be cleared (leave it
 * out to keep it), and a repeat always has a mode — "clear the repeat
 * config" is meaningless; switch modes by passing a new `repeat` object
 * (the reducer drops the prior mode's mode-specific field).
 */
function buildEditFieldUpdatesSchema(kinds: readonly FieldKind[]) {
	// Strict — same boundary rejection as the add item: a key outside the
	// shape is an error, not a silent strip.
	return z
		.strictObject({
			kind: z
				.enum(kinds as readonly [FieldKind, ...FieldKind[]])
				.describe(
					"The field's kind. Pass its CURRENT kind to edit in place, or a " +
						"different convertible kind to convert it — the patch is " +
						"validated against this kind's slots. Kinds are documented on " +
						"the `addFields` items' `kind`.",
				),
			id: idField()
				.optional()
				.describe("New id to rename to; leave it out to keep the current id."),
			label: labelField(),
			plain_label: plainLabelField(),
			...labelTextFields(),
			...questionDisplayFields(),
			answerType: hiddenAnswerTypeField(),
			askForConfirmation: confirmationField(),
			maxDimension: imageDimensionSchema
				.nullable()
				.optional()
				.describe(FIELD_DOCS.maxDimension),
			activity: connectActivitySchema.optional().describe(CONNECT_ACTIVITY_DOC),
			androidApp: androidAppField(),
			hint: hintField(),
			help: helpField(),
			extended_hint: proseTemplateSchema
				.nullable()
				.optional()
				.describe(FIELD_DOCS.extended_hint),
			extended_help: proseTemplateSchema
				.nullable()
				.optional()
				.describe(FIELD_DOCS.extended_help),
			extended_validate_msg: proseTemplateSchema
				.nullable()
				.optional()
				.describe(FIELD_DOCS.extended_validate_msg),
			addFirstLabel: proseTemplateSchema
				.nullable()
				.optional()
				.describe(
					"Button text for adding the first entry in a repeating group.",
				),
			addLabel: proseTemplateSchema
				.nullable()
				.optional()
				.describe(
					"Button text for adding another entry in a repeating group. Also used for the first when no separate text is set.",
				),
			plain_help: plainHelpField(),
			required: requiredField(),
			relevant: relevantField(),
			validate: validateConfigField().nullable().optional(),
			calculate: calculateField(),
			answerNamespace: namespaceField(),
			lockedInHq: questionLockField(),
			default_value: defaultValueField(),
			field_list: fieldListField(),
			// A select source is required state and cannot be cleared. Omission
			// keeps it; a value atomically replaces the complete arm.
			optionsSource: optionsSourceField().optional(),
			caseWrite: caseWriteField(),
			repeat: repeatConfigDiscriminated().optional(),
		})
		.superRefine((patch, ctx) => {
			checkQuestionDisplay(patch.kind, patch, ctx);
			for (const key of EDIT_GATED_KEYS) {
				// Any PRESENT value — null included — on a slot the kind
				// doesn't declare rejects: there's nothing there to set OR
				// clear, and a stray null must never read as intent.
				if (
					patch[key] !== undefined &&
					!fieldKindDeclaresKey(patch.kind, key)
				) {
					undeclaredSlotIssue(ctx, patch.kind, key);
				}
			}
			if (patch.caseWrite !== undefined && !kindSavesAnswer(patch.kind)) {
				undeclaredSlotIssue(ctx, patch.kind, "caseWrite");
			}
			gateDisplayFlags(ctx, patch.kind, {
				fieldList: patch.field_list !== undefined,
				plainLabel: patch.plain_label !== undefined,
				plainHelp: patch.plain_help !== undefined,
			});
			gateRepeatSlot(ctx, patch.kind, patch.repeat);
		});
}

/**
 * Bundle of generated SA tool schemas. The `addFieldsItemSchema` is the
 * per-item shape used inside `z.array(...)` for the batch-add tool —
 * exposed separately so consumers that wrap it in their own input
 * schema (which adds the canonical module/form UUID address) can reuse the same
 * inferred TS type; its inferred type is also the `FlatField` processing
 * shape the add-path pipeline types against.
 */
export type GeneratedToolSchemas = {
	addFieldsItemSchema: ReturnType<typeof buildAddFieldsItemSchema>;
	editFieldUpdatesSchema: ReturnType<typeof buildEditFieldUpdatesSchema>;
};

/**
 * Generate the SA field-mutation tool schemas from the field registry.
 * `kinds` defaults to the authoritative `fieldKinds` tuple; tests may pass
 * a subset to exercise generator behavior without pulling in the full
 * registry.
 */
export function generateToolSchemas(
	kinds: readonly FieldKind[] = fieldKinds,
): GeneratedToolSchemas {
	return {
		// An existing case change can own a position brought in with the form.
		// New case changes are created by the case operation tool.
		addFieldsItemSchema: buildAddFieldsItemSchema(
			kinds.filter((kind) => kind !== "case_change"),
		),
		editFieldUpdatesSchema: buildEditFieldUpdatesSchema(kinds),
	};
}
