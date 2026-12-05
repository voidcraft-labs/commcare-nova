import { submissionLayout } from "@/lib/domain/submissionLayout";
/**
 * Field-level validation rules.
 *
 * Each rule inspects a single domain `Field` entity in its form context and
 * returns zero or more `ValidationError` objects. The runner walks the
 * form's rose tree (via `buildFieldTree`) and invokes every rule on every
 * node, recursing through container kinds.
 *
 * All rules operate on the domain shape — `field.kind`, `field.validate`,
 * `field.optionsSource` — never on derived CommCare mappings. What a field
 * saves to a case is its form's case operations, judged in
 * `caseOperations.ts`. The only wire tokens
 * appearing here are the `kind` string literals themselves, which match
 * CommCare's field-kind taxonomy and stay stable.
 */

import type { BlueprintDoc, Field, Uuid } from "@/lib/domain";
import {
	duplicateSelectOptionValues,
	effectiveAppLocalization,
	fieldKindCarriesValidation,
	filledProse,
	makeTranslationUnitId,
	mintSelectOptionPlaceholder,
	projectProseTemplate,
	proseTemplateIsEmpty,
	proseTemplateText,
	repairSelectOptionValue,
	selectOptionValueProblem,
	snapshotTranslationUnits,
} from "@/lib/domain";
import { formStructure } from "@/lib/domain/expression/formStructure";
import { inferStructuralTemporalType } from "@/lib/domain/expression/temporalType";
import {
	MEDIA_ROLES,
	type Media,
	type MediaRole,
} from "@/lib/domain/multimedia";
import {
	heldOpeningRepeatNeed,
	type QueryRepeatNeed,
	requestedQueryPlacement,
} from "@/lib/domain/queryRepeatPlacement";
import {
	freeQuestionId,
	questionIdProblem,
	questionIdProblemSentence,
} from "@/lib/domain/questionId";
import {
	answerNamespaceProblem,
	submittedAction,
} from "@/lib/domain/submittedAnswerName";
import { buildFieldTree } from "@/lib/preview/engine/fieldTree";
import { androidAppAnswerProblem } from "../../xform/androidApp";
import { fieldDisplayProblem } from "../../xform/readDisplaySettings";
import { type ValidationError, validationError } from "../errors";

/** Presence is structural; a parsed expression cannot be an empty source string. */
function readExpression(
	field: Field,
	key: "required" | "calculate" | "validate" | "repeat_count" | "ids_query",
): unknown {
	return (field as unknown as Record<string, unknown>)[key];
}

/** Context passed to each per-field rule so errors carry full provenance. */
interface FieldContext {
	formName: string;
	moduleName: string;
	moduleUuid: Uuid;
	formUuid: Uuid;
	/** The whole doc — AST-stored expression slots print against it. */
	doc: BlueprintDoc;
}

// ── Rules ──────────────────────────────────────────────────────────

function selectNoOptions(field: Field, ctx: FieldContext): ValidationError[] {
	if (field.kind !== "single_select" && field.kind !== "multi_select")
		return [];
	if (
		field.optionsSource.kind !== "inline" ||
		field.optionsSource.options.length > 0
	) {
		return [];
	}
	const typeName =
		field.kind === "single_select" ? "single-select" : "multi-select";
	return [
		validationError(
			"SELECT_NO_OPTIONS",
			"field",
			`Field "${field.id}" in "${ctx.formName}" is a ${typeName} field but has no options to choose from. Add at least one option with a value and label.`,
			{
				moduleUuid: ctx.moduleUuid,
				moduleName: ctx.moduleName,
				formUuid: ctx.formUuid,
				formName: ctx.formName,
				fieldUuid: field.uuid,
				fieldId: field.id,
			},
		),
	];
}

/**
 * A choice's stored VALUE is the answer token, and the wire cannot carry
 * one holding whitespace: CommCare Android throws on any select value with
 * a space, and a multi-select answer is a space-joined token list. A value
 * written like `instance('abc')` is read by CommCare HQ's build as a data
 * source the form reads. An empty value saves nothing, indistinguishable
 * from "unanswered".
 * `lib/domain/selectOptionValue.ts` owns the grammar; this rule applies it
 * to inline options, with `CASE_PROPERTY_OPTION_VALUE_INVALID` (`app.ts`)
 * covering the catalog copy.
 */
function selectOptionValueInvalid(
	field: Field,
	ctx: FieldContext,
): ValidationError[] {
	if (field.kind !== "single_select" && field.kind !== "multi_select")
		return [];
	if (field.optionsSource.kind !== "inline") return [];
	const errors: ValidationError[] = [];
	const options = field.optionsSource.options;
	options.forEach((option, index) => {
		const problem = selectOptionValueProblem(option.value);
		if (problem === undefined) return;
		// Two readings of the label: the projection (references resolved to
		// their current names) is what a person sees and so what the message
		// shows; the plain text is the slug input, since a reference has no
		// words worth minting a value from.
		const shownLabel = projectProseTemplate(option.label, ctx.doc).text.trim();
		const position = `Option ${index + 1}${shownLabel ? ` ("${shownLabel}")` : ""} of field "${field.id}" in "${ctx.formName}"`;
		const suggestion = repairSelectOptionValue(
			option.value,
			proseTemplateText(option.label),
			mintSelectOptionPlaceholder(index + 1).value,
			new Set(options.filter((other) => other !== option).map((o) => o.value)),
		);
		const message =
			problem === "empty"
				? `${position} has an empty value. A choice's value is the answer the app stores, so an empty one saves nothing and reads as unanswered. Give it a value such as "${suggestion}": a lowercase slug with words joined by underscores, with the wording kept in the label.`
				: problem === "whitespace"
					? `${position} has the value ${JSON.stringify(option.value)}, which contains a space. A choice's value is the answer the app stores, not the wording, and the device refuses a choice value holding a space (a multi-select answer is a space-separated list of these values). Use "${suggestion}" instead: a lowercase slug with words joined by underscores, with the wording kept in the label.`
					: `${position} has the value ${JSON.stringify(option.value)}, which CommCare HQ reads as a data source the form reads: the value sits in the form's source as written, and HQ's build reads instance('…') there wherever it stands. Use "${suggestion}" instead: a lowercase slug with words joined by underscores, with the wording kept in the label.`;
		errors.push(
			validationError(
				"SELECT_OPTION_VALUE_INVALID",
				"field",
				message,
				{
					moduleUuid: ctx.moduleUuid,
					moduleName: ctx.moduleName,
					formUuid: ctx.formUuid,
					formName: ctx.formName,
					fieldUuid: field.uuid,
					fieldId: field.id,
				},
				{
					optionUuid: option.uuid,
					optionValue: option.value,
					problem,
					suggestedValue: suggestion,
				},
			),
		);
	});
	return errors;
}

/** Core's BooleanData.cast rejects every nonblank ready or insert assignment.
 * A literal and a constant condition decide that outcome without worker data. */
function hiddenAnswerAssignments(
	field: Field,
	ctx: FieldContext,
): ValidationError[] {
	if (field.kind !== "hidden") return [];
	const at = {
		moduleUuid: ctx.moduleUuid,
		moduleName: ctx.moduleName,
		formUuid: ctx.formUuid,
		formName: ctx.formName,
		fieldUuid: field.uuid,
		fieldId: field.id,
	};
	const calculation = field.calculate;
	if (calculation !== undefined) {
		if (
			field.answerType === "boolean" &&
			["date", "datetime"].includes(
				inferStructuralTemporalType(calculation) ?? "",
			)
		) {
			return [
				validationError(
					"HIDDEN_ANSWER_CALCULATION",
					"field",
					`The calculation for “${field.id}” returns a date. You can compare the date to get a yes or no answer, or choose a date answer type.`,
					at,
					{ problem: "date-as-boolean" },
				),
			];
		}
		if (
			field.answerType === "multi_select" &&
			calculation.kind === "term" &&
			calculation.term.kind === "literal" &&
			typeof calculation.term.value === "string" &&
			/^ +[^ ]/.test(calculation.term.value)
		) {
			return [
				validationError(
					"HIDDEN_ANSWER_CALCULATION",
					"field",
					`The calculation for “${field.id}” starts with an empty choice. You can start the list with its first choice.`,
					at,
					{ problem: "empty-choice" },
				),
			];
		}
	}
	if (field.answerType !== "boolean") return [];
	const seed = field.default_value;
	if (seed === undefined) return [];
	const nonblank =
		seed.kind === "match-all" ||
		seed.kind === "match-none" ||
		(seed.kind === "term" &&
			seed.term.kind === "literal" &&
			seed.term.value !== null &&
			seed.term.value !== "");
	if (!nonblank) return [];
	return [
		validationError(
			"HIDDEN_BOOLEAN_STARTING_ANSWER",
			"field",
			`The starting answer for “${field.id}” cannot open or add its repeat row. CommCare sets a yes or no hidden answer through Calculation. You can move the starting value there or choose another answer type.`,
			at,
		),
	];
}

/**
 * `required` makes no sense on a hidden field. The field is never shown, so
 * the user can't fill it — if its computed / default value ever resolves
 * empty while marked required, the form blocks submission with no visible
 * input to remedy. CommCare's authoring model forbids it outright: Vellum's
 * DataBindOnly (the Hidden Value type) sets `requiredAttr: notallowed`. The
 * field schema already drops `required` from `hidden`; this rule is the
 * backstop for a value that reaches the doc through a lenient path, so the
 * mistake surfaces as a clear message instead of a silently-dropped bind.
 */
function requiredOnHidden(field: Field, ctx: FieldContext): ValidationError[] {
	if (field.kind !== "hidden") return [];
	const required = readExpression(field, "required");
	if (!required) return [];
	return [
		validationError(
			"REQUIRED_ON_HIDDEN",
			"field",
			`Field "${field.id}" in "${ctx.formName}" is a hidden field with \`required\` set, but a hidden field is never shown to the user. If its value ever comes out empty the form can't be submitted and there's no input on screen to fix it. Hidden fields can't be required. Clear \`required\`; if someone really must answer this, make it a visible field (change its kind).`,
			{
				moduleUuid: ctx.moduleUuid,
				moduleName: ctx.moduleName,
				formUuid: ctx.formUuid,
				formName: ctx.formName,
				fieldUuid: field.uuid,
				fieldId: field.id,
			},
		),
	];
}

/**
 * `calculate` belongs ONLY on a hidden field. On a visible input it's the
 * read-only-but-looks-editable footgun: the control still renders, but its
 * value is silently overwritten by the recompute, so the user types into a
 * field that ignores them. CommCare's authoring model agrees — Vellum shows
 * the calculate widget only on hidden nodes (`calculateAttr: visible_if_present`,
 * "highly discouraged" on data inputs). The sibling of `requiredOnHidden`:
 * the field schema drops `calculate` from every visible kind, and this rule
 * backstops a value that reaches the doc through a lenient path with a clear
 * message rather than a silently-mishandled bind.
 */
function calculateOnVisibleInput(
	field: Field,
	ctx: FieldContext,
): ValidationError[] {
	if (field.kind === "hidden") return [];
	const calculate = readExpression(field, "calculate");
	if (!calculate) return [];
	return [
		validationError(
			"CALCULATE_ON_VISIBLE_INPUT",
			"field",
			`Field "${field.id}" (kind "${field.kind}") in "${ctx.formName}" has a \`calculate\` set, but only a hidden field can carry one. On a visible field a \`calculate\` makes it read-only, the user sees an editable control whose value is silently replaced by the computed result, so their input is ignored. Move the computed value to a hidden field and reference it, or clear \`calculate\` to let the user enter the value.`,
			{
				moduleUuid: ctx.moduleUuid,
				moduleName: ctx.moduleName,
				formUuid: ctx.formUuid,
				formName: ctx.formName,
				fieldUuid: field.uuid,
				fieldId: field.id,
			},
		),
	];
}

/**
 * Validation (`validate` + `validate_msg`) only makes sense on input
 * fields — the user must enter a value AND see an error. We flag either
 * key being set on a non-input kind so typos produce a clear message
 * instead of being silently dropped by the XForm emitter.
 */
function validationOnNonInputType(
	field: Field,
	ctx: FieldContext,
): ValidationError[] {
	if (fieldKindCarriesValidation(field.kind)) return [];
	const validateExpr = readExpression(field, "validate");
	const validateMsg = (field as unknown as Record<string, unknown>)
		.validate_msg;
	if (!validateExpr && !validateMsg) return [];
	const reported = validateExpr ? "validate" : "validate_msg";
	return [
		validationError(
			"VALIDATION_ON_NON_INPUT_KIND",
			"field",
			`Field "${field.id}" (kind "${field.kind}") in "${ctx.formName}" has \`${reported}\` set, but ${field.kind} fields can't have validation. Only input kinds (text, int, date, select, etc.) support constraint messages. Structural containers, labels, and hidden/computed fields can't show an error to the user. Clear \`${reported}\`, or change the field's kind.`,
			{
				moduleUuid: ctx.moduleUuid,
				moduleName: ctx.moduleName,
				formUuid: ctx.formUuid,
				formName: ctx.formName,
				fieldUuid: field.uuid,
				fieldId: field.id,
				field: reported,
			},
			{ field: reported },
		),
	];
}

/**
 * Repeat fields in `count_bound` and `query_bound` modes carry an XPath
 * expression that the wire emitter writes into a JavaRosa-parsed
 * attribute (`jr:count` and the `<setvalue value="join(' ', …)">` pair
 * respectively). JavaRosa's XPath parser rejects empty input outright —
 * an empty `jr:count=""` produces "Bad node:
 * org.javarosa.xpath.parser.ast.ASTNodeAbstractExpr", and a malformed
 * `join(' ', )` setvalue is a syntax error. The wire emitter writes
 * these unconditionally, so the only place to catch the configuration
 * error is here.
 *
 * `user_controlled` repeats have no XPath field — the runtime adds
 * iterations via UI — so they're skipped.
 */
function emptyRepeatXPath(field: Field, ctx: FieldContext): ValidationError[] {
	if (field.kind !== "repeat") return [];
	const errors: ValidationError[] = [];
	const loc = {
		moduleUuid: ctx.moduleUuid,
		moduleName: ctx.moduleName,
		formUuid: ctx.formUuid,
		formName: ctx.formName,
		fieldUuid: field.uuid,
		fieldId: field.id,
	};

	if (field.repeat_mode === "count_bound") {
		const expr = field.repeat_count;
		if (expr === undefined) {
			errors.push(
				validationError(
					"EMPTY_REPEAT_COUNT",
					"field",
					`Field "${field.id}" in "${ctx.formName}" is a count-bound repeat but has no \`repeat_count\` expression. Set it to an XPath that resolves to the number of iterations, a hashtag reference like \`#form/desired_count\` for a user-supplied count, or a literal like \`5\` for a fixed count.`,
					{ ...loc, field: "repeat_count" },
					{ field: "repeat_count" },
				),
			);
		}
	} else if (field.repeat_mode === "query_bound") {
		const expr = field.data_source?.ids_query;
		if (expr === undefined) {
			errors.push(
				validationError(
					"EMPTY_IDS_QUERY",
					"field",
					`Field "${field.id}" in "${ctx.formName}" is a query-bound repeat but has no \`data_source.ids_query\` expression. Set it to an XPath that resolves to a list of case ids the runtime should iterate over. Typically a casedb filter like \`instance('casedb')/casedb/case[@case_type='visit'][@status='open']/@case_id\`.`,
					{ ...loc, field: "ids_query" },
					{ field: "ids_query" },
				),
			);
		}
	}
	return errors;
}

/**
 * Every field kind's ID follows the question-id grammar
 * (`lib/domain/questionId.ts`): HQ's form builder opens every Nova form, and
 * a question, group, repeat, Hidden Value or section (a group on the wire)
 * it can't keep, or one named like a node CommCare keeps for itself, stops
 * the form there. The finding offers a replacement free among the field's
 * siblings.
 */
function invalidFieldId(field: Field, ctx: FieldContext): ValidationError[] {
	const namespaceFindings = invalidAnswerNamespace(field, ctx);
	const problem = questionIdProblem(field.id);
	if (problem === undefined) return namespaceFindings;
	const layout = submissionLayout(
		ctx.formUuid,
		ctx.doc.fields,
		ctx.doc.fieldOrder,
	);
	const parentKey = layout.parents.get(field.uuid);
	const siblingUuids =
		parentKey === undefined ? [] : layout.children.get(parentKey);
	const siblings = new Set(
		(siblingUuids ?? [])
			.filter((uuid) => uuid !== field.uuid)
			.flatMap((uuid) => {
				const id = ctx.doc.fields[uuid]?.id;
				return id === undefined ? [] : [id];
			}),
	);
	const suggestedId = freeQuestionId(field.id, siblings);
	return [
		...namespaceFindings,
		validationError(
			"INVALID_FIELD_ID",
			"field",
			`Field "${field.id}" in "${ctx.formName}": ${questionIdProblemSentence(field.id, problem, suggestedId)}`,
			{
				moduleUuid: ctx.moduleUuid,
				moduleName: ctx.moduleName,
				formUuid: ctx.formUuid,
				formName: ctx.formName,
				fieldUuid: field.uuid,
				fieldId: field.id,
			},
			{ fieldUuid: field.uuid, problem, suggestedId },
		),
	];
}

/** A Hidden Value's receiving namespace that XML reserves, that no URI
 * spells, or that workers read as a stock transaction. */
function invalidAnswerNamespace(
	field: Field,
	ctx: FieldContext,
): ValidationError[] {
	if (field.kind !== "hidden" || field.answerNamespace === undefined) return [];
	const problem =
		answerNamespaceProblem(field.answerNamespace) ??
		(submittedAction(field.id, field.answerNamespace) === "stock"
			? "Workers use this namespace for stock transactions."
			: undefined);
	if (problem)
		return [
			validationError(
				"SUBMITTED_ANSWER_NAMESPACE",
				"field",
				`For hidden value "${field.id}", ${problem[0].toLowerCase()}${problem.slice(1)} Enter the receiving service’s namespace or clear it to use the form’s namespace.`,
				{
					moduleUuid: ctx.moduleUuid,
					moduleName: ctx.moduleName,
					formUuid: ctx.formUuid,
					formName: ctx.formName,
					fieldUuid: field.uuid,
					fieldId: field.id,
				},
				{ problem },
			),
		];
	return [];
}

/**
 * Two choices of one question holding the same value: HQ's form builder
 * reports it on exact string equality (Vellum `src/mugs/types/select.js`),
 * and an answer saved with it can't say which was chosen. The first holder
 * keeps the value; each later one is offered a free one. Only written
 * choices are read, as `selectOptionValueInvalid` reads them: a lookup
 * source's values are a table's rows and a cases source's are case ids.
 */
function selectOptionValueDuplicate(
	field: Field,
	ctx: FieldContext,
): ValidationError[] {
	if (field.kind !== "single_select" && field.kind !== "multi_select")
		return [];
	if (field.optionsSource.kind !== "inline") return [];
	const options = field.optionsSource.options;
	return duplicateSelectOptionValues(options.map((option) => option.value)).map(
		({ index, value, suggestion }) => {
			const option = options[index];
			return validationError(
				"SELECT_OPTION_VALUE_DUPLICATE",
				"field",
				`Two choices of "${field.id}" in "${ctx.formName}" both store "${value}", so a saved answer can't say which was chosen. "${suggestion}" is free for the second.`,
				{
					moduleUuid: ctx.moduleUuid,
					moduleName: ctx.moduleName,
					formUuid: ctx.formUuid,
					formName: ctx.formName,
					fieldUuid: field.uuid,
					fieldId: field.id,
				},
				{
					optionUuid: option?.uuid ?? "",
					optionValue: value,
					problem: "duplicate",
					suggestedValue: suggestion,
				},
			);
		},
	);
}

/**
 * A written choice needs a label in some language or media. HQ's form
 * builder drops an itext item blank in every language on save and keeps the
 * option's reference to it, so HQ's next build refuses the form, and an
 * option written without a `<label>` is one CommCare refuses to parse: no
 * spelling of an empty choice survives a save and a build. The label is
 * blank in every language exactly when the form builder's fill
 * (`translationFill.ts`) leaves it blank in the default language. Only
 * written choices are read: a lookup or cases source holds no option of its
 * own, its labels being row or record data.
 */
function selectOptionLabelEmpty(
	field: Field,
	ctx: FieldContext,
): ValidationError[] {
	if (field.kind !== "single_select" && field.kind !== "multi_select")
		return [];
	if (field.optionsSource.kind !== "inline") return [];
	const errors: ValidationError[] = [];
	const { defaultLanguage } = effectiveAppLocalization(ctx.doc.localization);
	field.optionsSource.options.forEach((option, index) => {
		const media = option.media;
		if (
			media?.image !== undefined ||
			media?.audio !== undefined ||
			media?.video !== undefined
		)
			return;
		const unit = snapshotTranslationUnits(ctx.doc).get(
			makeTranslationUnitId("field", field.uuid, "option", option.uuid),
		);
		const label =
			unit === undefined
				? option.label
				: filledProse(ctx.doc, unit, defaultLanguage);
		if (!proseTemplateIsEmpty(label)) return;
		errors.push(
			validationError(
				"SELECT_OPTION_LABEL_EMPTY",
				"field",
				`Option ${index + 1} of field "${field.id}" in "${ctx.formName}" has no label in any language and no image, audio or video. A worker would see an empty choice, and CommCare HQ's form builder cannot keep one. Give the choice a label, or attach media to it.`,
				{
					moduleUuid: ctx.moduleUuid,
					moduleName: ctx.moduleName,
					formUuid: ctx.formUuid,
					formName: ctx.formName,
					fieldUuid: field.uuid,
					fieldId: field.id,
				},
				{
					optionUuid: option.uuid,
					optionValue: option.value,
					optionPosition: String(index + 1),
				},
			),
		);
	});
	return errors;
}

/** What a person reads a field as: its label in the default language, or
 * its id where it has none. */
function fieldWords(field: Field | undefined, ctx: FieldContext): string {
	if (field === undefined) return "";
	const label =
		"label" in field && field.label !== undefined
			? projectProseTemplate(field.label, ctx.doc).text.trim()
			: "";
	return label.length > 0 ? label : field.id;
}

/** The sentence `QUERY_REPEAT_MODEL_ITERATION_SHAPE` says for its first
 * need, which the builder says too. */
export function queryRepeatModelIterationMessage(
	reason: QueryRepeatNeed["kind"],
	words: {
		readonly repeat: string;
		readonly outer: string;
		readonly group: string;
		readonly published: boolean;
	},
): string {
	const opening = `"${words.repeat}" takes its rows once, when the form opens${words.published ? ", as your published app does" : ""}`;
	const follow = words.published
		? "You can let its rows follow its query as the form is filled in, which moves where CommCare HQ keeps each row's record id"
		: "You can choose As answers change";
	switch (reason) {
		case "nested":
			return `${opening}, and inside "${words.outer}" that would give its rows the wrong records. ${follow}, or keep it outside "${words.outer}".`;
		case "query-reads-answers":
			return `${opening}, before the answer its query matches a record ID against is given, so it would find no records. ${follow}, or give that answer a starting value.`;
		case "row-condition":
			return `${opening}, and a row made while its condition hides an earlier one would take that row's record. ${follow}, or show every row.`;
		case "ancestor-condition-changes":
			return `${opening}, while a starting value hides "${words.group}" around it, so its rows would stay empty. ${follow}, or show "${words.group}" when the form opens.`;
		default: {
			const _exhaustive: never = reason;
			return _exhaustive;
		}
	}
}

/**
 * A query repeat whose held placement is model iteration, while the form
 * now holds it in a shape model iteration cannot run
 * (`lib/domain/queryRepeatPlacement.ts::heldOpeningRepeatNeed`). The
 * published app keeps each row's record id where model iteration writes it,
 * so the move to the count placement is stated and held with the change
 * that needs it (`lib/doc/queryRepeatPlacement.ts`); a batch that reaches
 * the gate without it is refused here, naming the first need.
 */
function queryRepeatModelIterationShape(
	field: Field,
	ctx: FieldContext,
): ValidationError[] {
	if (field.kind !== "repeat" || field.repeat_mode !== "query_bound") return [];
	const requested = requestedQueryPlacement(field.rowTiming);
	const placement = requested ?? field.placement;
	const structure = formStructure(ctx.doc, ctx.formUuid);
	if (structure === undefined) return [];
	const need =
		placement === "model-iteration"
			? heldOpeningRepeatNeed(structure, field.uuid)
			: undefined;
	if (need === undefined) {
		if (
			field.placement !== undefined &&
			requested !== undefined &&
			requested !== field.placement
		) {
			return [
				validationError(
					"QUERY_REPEAT_TIMING_MOVE",
					"field",
					`The timing for “${field.id}” in “${ctx.formName}” changes where your published app keeps each row's record ID. You can review that change to use the new timing.`,
					{
						formUuid: ctx.formUuid,
						formName: ctx.formName,
						moduleUuid: ctx.moduleUuid,
						moduleName: ctx.moduleName,
						fieldUuid: field.uuid,
						fieldId: field.id,
					},
				),
			];
		}
		return [];
	}
	const outer =
		need.kind === "nested" ? ctx.doc.fields[need.repeatUuid] : undefined;
	const group =
		need.kind === "ancestor-condition-changes"
			? ctx.doc.fields[need.groupUuid]
			: undefined;
	const words = {
		repeat: fieldWords(field, ctx),
		// Only a held model iteration takes its rows at opening in the
		// published app; a held count already follows its query, and going
		// back to it moves no record ID.
		published: field.placement === "model-iteration",
		outer: fieldWords(outer, ctx),
		group: fieldWords(group, ctx),
	};
	return [
		validationError(
			"QUERY_REPEAT_MODEL_ITERATION_SHAPE",
			"field",
			queryRepeatModelIterationMessage(need.kind, words),
			{
				moduleUuid: ctx.moduleUuid,
				moduleName: ctx.moduleName,
				formUuid: ctx.formUuid,
				formName: ctx.formName,
				fieldUuid: field.uuid,
				fieldId: field.id,
			},
			{
				reason: need.kind,
				published: String(words.published),
				repeatLabel: words.repeat,
				...(need.kind === "nested" && {
					repeatUuid: need.repeatUuid,
					outerLabel: words.outer,
				}),
				...(need.kind === "ancestor-condition-changes" && {
					groupUuid: need.groupUuid,
					groupId: group?.id ?? "",
					groupLabel: words.group,
				}),
			},
		),
	];
}

function displayCombination(
	field: Field,
	ctx: FieldContext,
): ValidationError[] {
	const problem =
		field.kind === "group" &&
		field.repeatsPerRow !== undefined &&
		!(ctx.doc.fieldOrder[field.uuid] ?? []).some(
			(child) => ctx.doc.fields[child]?.kind === "repeat",
		)
			? "This group needs a repeat to lay out its entries. You can add a repeat or clear Repeat items per row."
			: fieldDisplayProblem(field);
	if (!problem) return [];
	return [
		validationError(
			"QUESTION_DISPLAY_COMBINATION_INVALID",
			"field",
			problem,
			{
				fieldUuid: field.uuid,
				fieldId: field.id,
				formName: ctx.formName,
				formUuid: ctx.formUuid,
				moduleName: ctx.moduleName,
				moduleUuid: ctx.moduleUuid,
			},
			// The display checker's sentence is written for the author.
			{ displayProblem: problem },
		),
	];
}

const ROLE_NOUNS: Readonly<Record<MediaRole, string>> = {
	image: "image",
	audio: "audio",
	video: "video",
	videoInline: "inline video",
};

function localizedMedia(field: Field, ctx: FieldContext): ValidationError[] {
	const bundles: (Media | undefined)[] = Object.values(
		field.retainedMedia ?? {},
	);
	if ("label_media" in field) bundles.push(field.label_media);
	if ("help_media" in field) bundles.push(field.help_media);
	if ("optionsSource" in field && field.optionsSource.kind === "inline")
		for (const choice of field.optionsSource.options)
			bundles.push(choice.media);
	const languages = effectiveAppLocalization(
		ctx.doc.localization,
	).languageOrder;
	for (const media of bundles) {
		if (!media?.mediaByLanguage) continue;
		let problem: { kind: string; role?: string; message: string } | undefined;
		if (
			media.formDefaultLanguage &&
			!languages.includes(media.formDefaultLanguage)
		)
			problem = {
				kind: "default-outside-app",
				message:
					"The language this media inherits from is no longer in the app. Choose a shared file.",
			};
		for (const [language, values] of Object.entries(media.mediaByLanguage)) {
			if (!languages.includes(language))
				problem = {
					kind: "language-outside-app",
					message:
						"This media names a language outside the app. Choose an app language for the file.",
				};
			for (const role of MEDIA_ROLES)
				if (values[role] !== undefined && !media[role])
					problem = {
						kind: "needs-shared",
						role,
						message: `A translated ${ROLE_NOUNS[role]} needs a shared file. Choose the shared ${ROLE_NOUNS[role]} for this question or choice first, or remove its translated files.`,
					};
		}
		if (problem)
			return [
				validationError(
					"FORM_MEDIA_LANGUAGE",
					"field",
					problem.message,
					{
						moduleUuid: ctx.moduleUuid,
						moduleName: ctx.moduleName,
						formUuid: ctx.formUuid,
						formName: ctx.formName,
						fieldUuid: field.uuid,
						fieldId: field.id,
					},
					{
						mediaProblem: problem.kind,
						...(problem.role && { mediaRole: problem.role }),
					},
				),
			];
	}
	return [];
}

function androidAppAnswer(field: Field, ctx: FieldContext): ValidationError[] {
	const problem = androidAppAnswerProblem(ctx.doc, ctx.formUuid, field);
	if (problem === undefined) return [];
	return [
		validationError(
			"ANDROID_APP_ANSWER_INVALID",
			"field",
			problem,
			{
				moduleUuid: ctx.moduleUuid,
				moduleName: ctx.moduleName,
				formUuid: ctx.formUuid,
				formName: ctx.formName,
				fieldUuid: field.uuid,
				fieldId: field.id,
			},
			{ problem },
		),
	];
}

const FIELD_RULES = [
	displayCombination,
	localizedMedia,
	androidAppAnswer,
	selectNoOptions,
	selectOptionValueInvalid,
	selectOptionValueDuplicate,
	selectOptionLabelEmpty,
	hiddenAnswerAssignments,
	requiredOnHidden,
	calculateOnVisibleInput,
	invalidFieldId,
	validationOnNonInputType,
	emptyRepeatXPath,
	queryRepeatModelIterationShape,
];

/**
 * Run every field-level rule on every field under `formUuid`, recursing
 * through container fields. Uses `buildFieldTree` so the structure walked
 * matches the engine's canonical traversal shape.
 */
export function runFieldRules(
	doc: BlueprintDoc,
	formUuid: Uuid,
	ctx: Omit<FieldContext, "doc">,
): ValidationError[] {
	const errors: ValidationError[] = [];
	const fullCtx: FieldContext = { ...ctx, doc };
	const tree = buildFieldTree(formUuid, doc.fields, doc.fieldOrder);
	const walk = (nodes: typeof tree): void => {
		for (const node of nodes) {
			for (const rule of FIELD_RULES) {
				errors.push(...rule(node.field, fullCtx));
			}
			if (node.children) walk(node.children);
		}
	};
	walk(tree);
	return errors;
}
