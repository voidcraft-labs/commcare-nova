// lib/domain/basicCaseSlots.ts
//
// Which case changes of a form take a slot of its Case Management settings
// (a basic slot): the own arm's slot, and the subcase slots of the creates.
// These are domain facts over the document, because what a form's entry
// supplies reads them: CommCare HQ gives a session value to the case a
// registration creates only where its own arm takes the basic slot, and to
// each basic subcase outside a repeat
// (`suite_xml/sections/entries.py::EntriesHelper.get_new_case_id_datums_meta`).
// `lib/commcare/placement.ts::planPlacements` builds every placement on this
// one answer, so the session values the checker admits and the datums the
// wire writes cannot disagree.
//
// A basic slot is eligible only where HQ's Case Management page would keep
// what the operation means: the page offers and saves the shapes
// `case_config_utils.js` reads, and HQ's build writes them as
// `xform.py::XForm._create_casexml` does.
//
// Pure. A form's facts are an answer of the form's slice and of what the
// facts read of its menu, as named values (`answers.ts::partsAnswer`), and
// its slots an answer over its facts (`answers.ts::answerOverBy`): neither
// takes the document, and a form an edit elsewhere left as it was keeps both.
// Each is kept only where its parts are settled; a draft or a document still
// open to a write is derived for each time. The case types the modules name,
// one value for every form, are an answer of the `modules` record, held as
// one string, so the facts read them as a value and not as the record.

import { answerOverBy, partAnswer, partsAnswer } from "./answers";
import type { BlueprintDoc } from "./blueprint";
import {
	advancedCasePropertyNeedsAndroid,
	BASIC_CASE_PROPERTY_NAME_PATTERN,
} from "./casePropertyName";
import {
	caseNameCalendarDayRead,
	caseWriteCalendarDayRead,
	caseWriteValueField,
} from "./caseWriteViews";
import type { Expression } from "./expression/types";
import { walkExpressionNodes } from "./expression/walk";
import { type Field, isCaptureField, isContainer } from "./fields";
import { firstOrderedModuleListingForm } from "./formMembership";
import { type FormSlice, formSliceOf } from "./formSlice";
import {
	CASE_LOADING_FORM_TYPES,
	type CaseOperation,
	type CaseOperationWrite,
	caseHasSubmittedAttribution,
	caseOperationRunsPerSelectedCase,
	type Form,
	operationSavesOnlyChanged,
	orderedCaseOperations,
	RESERVED_CASE_OPERATION_TYPES,
} from "./forms";
import { caseSelectionCardinality, moduleHasCaseListMenuItem } from "./modules";
import type {
	CasePlacement,
	PlacementIneligibility,
	PlacementIneligibilityReason,
	SaveToCasePlacement,
} from "./placements";
import { isHeldOnlyCaseWriteName } from "./standardCaseProperties";
import { sliceSubmissionLayout } from "./submissionLayout";
import type { Uuid } from "./uuid";

// ── The form's facts ────────────────────────────────────────────────────

/** HQ's Case Management condition offers these question kinds
 * (`case_config_utils.js::getQuestions('select select1')`, widened by
 * Hidden Values and labels). */
const STATEABLE_QUESTION_KINDS: ReadonlySet<string> = new Set([
	"single_select",
	"multi_select",
	"hidden",
	"label",
]);

export interface CaseSlotFacts {
	readonly formUuid: Uuid;
	readonly form: Form;
	/** The form's own content (`formSlice.ts`): every field the facts read
	 *  is read from it. */
	readonly slice: FormSlice;
	readonly moduleUuid: Uuid | undefined;
	/** The case type of the menu that lists the form. */
	readonly moduleCaseType: string | undefined;
	readonly registration: boolean;
	/** A follow-up or close form whose module selects several cases. */
	readonly severalCases: boolean;
	readonly operations: readonly CaseOperation[];
	readonly own: CaseOperation | undefined;
	/** A close form, or a registration with a close condition. */
	readonly closesOwn: boolean;
	/** The repeat each field of the form stands in, innermost first; absent
	 *  for a field in no repeat. A repeat's own entry is its parent's. */
	readonly submittedChildren: ReadonlyMap<Uuid, readonly Uuid[]>;
	readonly repeatOf: ReadonlyMap<Uuid, Uuid | undefined>;
	readonly positionedOperations: ReadonlySet<Uuid>;
	readonly moduleCaseTypes: ReadonlySet<string>;
}

/** The case types `modules` names: one answer of the `modules` record
 *  (`answers.ts`) for every form of a document, so a whole-document pass
 *  derives it once. */
const moduleCaseTypesOf = partAnswer(
	"module case types",
	(modules: BlueprintDoc["modules"]): ReadonlySet<string> =>
		new Set(
			Object.values(modules).flatMap((mod) =>
				mod.caseType ? [mod.caseType] : [],
			),
		),
);

/**
 * A form's facts with the document they were asked of, for the analyses that
 * read beyond the form (the Advanced procedure, the placement plan). The
 * facts themselves hold no document; a scope is made for its caller and kept
 * by no answer.
 */
export interface FormCaseScope extends CaseSlotFacts {
	readonly doc: BlueprintDoc;
}

/** `formUuid`'s facts in `doc`, with `doc` beside them. */
export function formCaseScope(
	doc: BlueprintDoc,
	formUuid: Uuid,
): FormCaseScope {
	return { ...caseSlotFacts(doc, formUuid), doc };
}

function owningModule(doc: BlueprintDoc, formUuid: Uuid): Uuid | undefined {
	return firstOrderedModuleListingForm(doc, formUuid) as Uuid | undefined;
}

/** What a form's facts read: its slice, and of the document, as values, the
 *  menu that lists the form, that menu's case type, whether it selects
 *  several cases, and the modules record for its shared set of case types. */
interface FactsInputs {
	readonly slice: FormSlice;
	readonly moduleUuid: Uuid | undefined;
	readonly moduleCaseType: string | undefined;
	readonly moduleSelectsSeveral: boolean;
	readonly modules: BlueprintDoc["modules"];
}

/** The facts of `formUuid` the slot eligibility reads. */
export function caseSlotFacts(
	doc: BlueprintDoc,
	formUuid: Uuid,
): CaseSlotFacts {
	const slice = formSliceOf(doc, formUuid);
	if (slice === undefined)
		throw new Error(
			`Nova was asked where form ${formUuid} keeps its case changes, and the app does not hold that form.`,
		);
	const moduleUuid = owningModule(doc, formUuid);
	const module = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
	return factsOf({
		slice,
		moduleUuid,
		moduleCaseType: module?.caseType,
		moduleSelectsSeveral:
			module !== undefined && caseSelectionCardinality(module) === "multiple",
		modules: doc.modules,
	});
}

/** One answer per form slice and the inputs beside it (`answers.ts`). */
const factsOf = partsAnswer(
	"case slot facts",
	{
		slice: true,
		moduleUuid: true,
		moduleCaseType: true,
		moduleSelectsSeveral: true,
		modules: true,
	},
	deriveCaseSlotFacts,
);

function deriveCaseSlotFacts(inputs: FactsInputs): CaseSlotFacts {
	const { slice } = inputs;
	const { form, formUuid } = slice;
	const operations = orderedCaseOperations(form);
	const submittedChildren = sliceSubmissionLayout(slice).children;
	const repeatOf = new Map<Uuid, Uuid | undefined>();
	const positionedOperations = new Set<Uuid>();
	const walk = (parent: Uuid, repeat: Uuid | undefined): void => {
		for (const uuid of submittedChildren.get(parent) ?? []) {
			const field = slice.fields[uuid];
			if (field === undefined) continue;
			repeatOf.set(uuid, repeat);
			if (field.kind === "case_change")
				positionedOperations.add(field.operationUuid);
			walk(uuid, field.kind === "repeat" ? uuid : repeat);
		}
	};
	walk(formUuid, undefined);
	const built: CaseSlotFacts = {
		formUuid,
		form,
		slice,
		moduleUuid: inputs.moduleUuid,
		moduleCaseType: inputs.moduleCaseType,
		registration: form.type === "registration",
		severalCases:
			CASE_LOADING_FORM_TYPES.has(form.type) && inputs.moduleSelectsSeveral,
		operations,
		own: operations.find((op) => op.action === "own"),
		closesOwn:
			form.type === "close" ||
			(form.type === "registration" && form.closeCondition !== undefined),
		submittedChildren,
		repeatOf,
		positionedOperations,
		moduleCaseTypes: moduleCaseTypesOf(inputs.modules),
	};
	return built;
}

// ── The names HQ's build appends ────────────────────────────────────────

/** The element HQ's build appends to the data root for the worker's update
 *  (`xform.py::XForm._add_usercase`). */
export const USERCASE_BLOCK_NAME = "commcare_usercase";

/** These changes need a Save to Case block even if the individual
 * answers could otherwise be assigned by a Basic or Advanced action. */
export function needsCaseBlock(operation: CaseOperation): boolean {
	return (
		(operation.action === "create" &&
			(operation.typeCalculation !== undefined ||
				operation.typeChoice !== undefined ||
				operation.typeExpression !== undefined)) ||
		operation.closeAfter === true ||
		operation.retype !== undefined ||
		operation.retypeExpression !== undefined ||
		operation.closeCondition !== undefined ||
		operation.ownerCondition !== undefined ||
		operation.ownerAfterCreate !== undefined
	);
}

/** An unplaced worker update can take the one Basic action. A held
 * Save to Case block and a change placed in the form keep their own rows. */
export function basicWorkerAction(
	facts: CaseSlotFacts,
): CaseOperation | undefined {
	return facts.operations.find(
		(operation) =>
			isWorkerRecordUpdate(operation) &&
			operation.placement?.kind !== "save-to-case" &&
			!facts.positionedOperations.has(operation.uuid) &&
			!needsCaseBlock(operation) &&
			usercaseSlotReasons(facts, operation).length === 0 &&
			(operation.placement?.kind === "basic" ||
				!appendedNameTaken(facts, USERCASE_BLOCK_NAME, undefined)),
	);
}

/** The element HQ's build appends for the basic subcase at `index`, where
 *  its repeat holds another or it runs in none
 *  (`models/form_actions.py::OpenSubCaseAction.form_element_name`). */
export function subcaseBlockName(index: number): string {
	return `subcase_${index}`;
}

/**
 * Whether a name an author gave stands where HQ's build appends the element
 * `name`: a question, group or repeat directly in the rows of `repeat`, or
 * at the data root where `repeat` is absent, beside the root's Connect
 * blocks. HQ's build appends a slot's case block by its name without asking
 * whether the parent already holds one (`xform.py::XForm._create_casexml`,
 * its subcase loop, and `_add_usercase`), so the form would hold two
 * elements of that name: the question's bind would select the block's
 * element too, and every read of the question's path would meet two nodes,
 * which Core refuses to read as one value. A slot whose
 * name is taken is not eligible (`appended-name-taken`), and its change
 * takes Save to Case. A held slot keeps its name, and the gate refuses the
 * author's name instead (`HELD_BLOCK_PATH_TAKEN`), which only renaming
 * resolves.
 */
export function appendedNameTaken(
	f: CaseSlotFacts,
	name: string,
	repeat: Uuid | undefined,
): boolean {
	for (const uuid of f.submittedChildren.get(repeat ?? f.formUuid) ?? [])
		if (f.slice.fields[uuid]?.id === name) return true;
	return false;
}

// ── Values and conditions ───────────────────────────────────────────────

/** The question a value reads bare, with no filter and no role, if it does. */
export function bareRead(value: Expression): Uuid | undefined {
	if (value.kind !== "term" || value.term.kind !== "field") return undefined;
	if (value.term.filters !== undefined || value.term.role !== undefined)
		return undefined;
	return value.term.uuid;
}

/** Source identity carried by the held basic own placement. */
export function externalIdCalendarDayField(
	operation: CaseOperation | undefined,
): Uuid | undefined {
	const placement = operation?.placement;
	return placement?.kind === "basic" && placement.slot === "own"
		? placement.externalIdCalendarDayField
		: undefined;
}

/** The retained direct datetime source, where the write still reads it. */
export function retainedExternalIdDayRead(
	field: Uuid | undefined,
	write: CaseOperationWrite,
): Extract<Expression, { kind: "term" }> | undefined {
	if (
		field === undefined ||
		write.property !== "external_id" ||
		write.via !== undefined ||
		write.value.kind !== "date-coerce"
	)
		return;
	const value = write.value.value;
	return value.kind === "term" &&
		value.term.kind === "field" &&
		value.term.spelling === undefined &&
		bareRead(value) === field
		? value
		: undefined;
}

/** The basic own slot can lower this date conversion to the direct question. */
export function basicOwnExternalIdDayValue(
	f: CaseSlotFacts,
	write: CaseOperationWrite,
):
	| {
			readonly field: Uuid;
			readonly value: Extract<Expression, { kind: "term" }>;
	  }
	| undefined {
	if (
		(f.form.type !== "followup" && f.form.type !== "close") ||
		f.severalCases ||
		f.moduleCaseType === undefined ||
		RESERVED_CASE_OPERATION_TYPES.has(f.moduleCaseType) ||
		write.condition !== undefined
	)
		return;
	const uuid = externalIdCalendarDayField(f.own);
	const value = retainedExternalIdDayRead(uuid, write);
	if (value === undefined || uuid === undefined) return;
	const field = f.slice.fields[uuid];
	return field?.kind === "datetime" &&
		f.repeatOf.has(uuid) &&
		f.repeatOf.get(uuid) === undefined
		? { field: uuid, value }
		: undefined;
}

/** A Basic follow-up can save one datetime answer's calendar day as its name. */
export function basicOwnNameCalendarDay(
	f: CaseSlotFacts,
	operation: CaseOperation,
): Extract<Expression, { kind: "term" }> | undefined {
	if (
		operation.action !== "own" ||
		(f.form.type !== "followup" && f.form.type !== "close") ||
		f.severalCases ||
		f.moduleCaseType === undefined ||
		RESERVED_CASE_OPERATION_TYPES.has(f.moduleCaseType) ||
		operation.name?.kind !== "format-date" ||
		operation.name.pattern !== "%Y-%m-%d" ||
		operation.name.date.kind !== "date-coerce"
	)
		return undefined;
	const value = operation.name.date.value;
	const uuid = bareRead(value);
	if (uuid === undefined || value.kind !== "term") return undefined;
	const field = f.slice.fields[uuid];
	return field?.kind === "datetime" &&
		f.repeatOf.has(uuid) &&
		f.repeatOf.get(uuid) === undefined
		? value
		: undefined;
}

/**
 * The question a held Basic create names its case from, where the name is that
 * question's calendar day: the registration's own case or a child case. HQ's
 * build copies the named question into the create block's untyped `case_name`
 * (`xform.py::XFormCaseBlock.add_create_block`), where Core keeps the day of a
 * date and time (`Recalculate.wrapData`), so the action names the question
 * itself. A create Nova places anew keeps the name its Save to Case block
 * computes.
 */
export function basicCreatedNameCalendarDay(
	f: Pick<CaseSlotFacts, "form"> & {
		readonly slice: Pick<BlueprintDoc, "fields">;
	},
	operation: CaseOperation,
): Extract<Expression, { kind: "term" }> | undefined {
	if (
		operation.placement?.kind !== "basic" ||
		(operation.action !== "create" &&
			(operation.action !== "own" || f.form.type !== "registration"))
	)
		return undefined;
	return caseNameCalendarDayRead(f.slice, operation.name);
}

/** A saved Basic action can name its question directly to write the calendar day. */
export function basicOwnPropertyCalendarDay(
	facts: CaseSlotFacts,
	write: CaseOperationWrite,
) {
	return facts.own?.placement?.kind === "basic"
		? caseWriteCalendarDayRead(facts.slice, write.value)
		: undefined;
}

/** The values a basic slot writes from: the name, the owner and each
 *  write's value, the name first. */
function slotValues(
	operation: CaseOperation,
	facts?: CaseSlotFacts,
): Expression[] {
	const own = operation.action === "own" ? facts : undefined;
	return [
		...(operation.name === undefined
			? []
			: [
					(own && basicOwnNameCalendarDay(own, operation)) ??
						(facts && basicCreatedNameCalendarDay(facts, operation)) ??
						operation.name,
				]),
		...(operation.rename === undefined ? [] : [operation.rename]),
		...(operation.owner === undefined ? [] : [operation.owner]),
		...(operation.writes ?? []).map(
			(write) =>
				(own && basicOwnExternalIdDayValue(own, write)?.value) ??
				(facts && operation.placement?.kind === "basic"
					? caseWriteCalendarDayRead(facts.slice, write.value)
					: undefined) ??
				write.value,
		),
	];
}

type RepeatRule =
	| { readonly kind: "none" }
	| { readonly kind: "within"; readonly repeat: Uuid | undefined };

const VALUE_REASON_ORDER: readonly PlacementIneligibilityReason[] = [
	"value-computed",
	"value-label",
	"value-in-repeat",
	"value-wrong-repeat",
];

/**
 * The value reasons of one basic slot: each value is a bare read of a
 * question that is no label or container, or a capture's link, and each
 * question stands where the slot reads it (`none`: in no repeat; `within`:
 * in no repeat or in `repeat`).
 */
function valueReasons(
	f: CaseSlotFacts,
	values: readonly Expression[],
	rule: RepeatRule,
): PlacementIneligibilityReason[] {
	const reasons = new Set<PlacementIneligibilityReason>();
	for (const value of values) {
		const source = caseWriteValueField(value);
		const field =
			source === undefined ? undefined : f.slice.fields[source.field];
		if (
			source === undefined ||
			field === undefined ||
			!f.repeatOf.has(source.field) ||
			(source.link && !isCaptureField(field))
		) {
			reasons.add("value-computed");
			continue;
		}
		if (field.kind === "label" || isContainer(field)) {
			reasons.add("value-label");
			continue;
		}
		const repeat = f.repeatOf.get(source.field);
		if (rule.kind === "none" && repeat !== undefined)
			reasons.add("value-in-repeat");
		if (
			rule.kind === "within" &&
			repeat !== undefined &&
			repeat !== rule.repeat
		)
			reasons.add("value-wrong-repeat");
	}
	return VALUE_REASON_ORDER.filter((reason) => reasons.has(reason));
}

/** A condition Case Management states: the question, the answer it
 *  compares with (absent for "is true") and HQ's operator. */
export interface StatedCondition {
	readonly question: Uuid;
	readonly answer?: string;
	readonly operator: "=" | "selected" | "boolean_true";
}

type ComparedValue =
	| { readonly kind: "literal"; readonly value: unknown }
	| {
			readonly kind: "choice";
			readonly field: Uuid;
			readonly options: readonly Uuid[];
	  };

function comparedValue(value: unknown): ComparedValue | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const node = value as { kind?: unknown; term?: unknown };
	const leaf = node.kind === "term" ? (node.term as { kind?: unknown }) : node;
	if (leaf === undefined || leaf === null) return undefined;
	if (leaf.kind === "literal")
		return { kind: "literal", value: (leaf as { value: unknown }).value };
	if (leaf.kind === "choice") {
		const choice = leaf as { field: Uuid; options: readonly Uuid[] };
		return { kind: "choice", field: choice.field, options: choice.options };
	}
	return undefined;
}

interface ConditionShape {
	readonly question: Uuid;
	readonly value?: ComparedValue;
	readonly operator: StatedCondition["operator"];
}

/**
 * The three shapes Case Management states (`xform.py::XForm.action_relevance`):
 * a question alone (`boolean_true`), a question equal to one value (`=`),
 * and a multi-select holding one value (`selected`). Anything else, a
 * `match-none` included, is no such shape. A question alone is read either
 * bare or through `boolean(...)`: HQ's build prints the question's path as
 * the block's relevance, which Core reads through `FunctionUtils.toBoolean`
 * (`XPathConditional.eval`), the operation `boolean` is.
 */
function conditionShape(condition: Expression): ConditionShape | undefined {
	const alone =
		bareRead(condition) ??
		(condition.kind === "call" &&
		condition.fn === "boolean" &&
		condition.args.length === 1
			? bareRead(condition.args[0])
			: undefined);
	if (alone !== undefined) return { question: alone, operator: "boolean_true" };
	if (condition.kind === "eq") {
		const left = bareRead(condition.left);
		const right = bareRead(condition.right);
		if (left !== undefined && right === undefined) {
			const value = comparedValue(condition.right);
			return value === undefined
				? undefined
				: { question: left, value, operator: "=" };
		}
		if (right !== undefined && left === undefined) {
			const value = comparedValue(condition.left);
			return value === undefined
				? undefined
				: { question: right, value, operator: "=" };
		}
		return undefined;
	}
	if (
		condition.kind === "multi-select-contains" &&
		condition.quantifier === "any" &&
		condition.values.length === 1
	) {
		const property = condition.property as unknown;
		const question =
			typeof property === "object" &&
			property !== null &&
			(property as { kind?: unknown }).kind === "term"
				? bareRead(property as Expression)
				: undefined;
		const value = comparedValue(condition.values[0]);
		return question === undefined || value === undefined
			? undefined
			: { question, value, operator: "selected" };
	}
	return undefined;
}

function inlineOptions(
	field: Field,
): readonly { readonly uuid: Uuid; readonly value: string }[] | undefined {
	if (field.kind !== "single_select" && field.kind !== "multi_select")
		return undefined;
	return field.optionsSource.kind === "inline"
		? field.optionsSource.options
		: undefined;
}

export interface ConditionScope {
	/** The subject is the form's own case. */
	readonly own: boolean;
	/** The repeat the subject runs in; absent at the form root. */
	readonly repeat: Uuid | undefined;
}

/**
 * Why Case Management cannot state `condition` for a subject, every failed
 * rule in table order, or what it states. Absent and `match-all` are stated
 * as no condition.
 */
export function stateCondition(
	f: CaseSlotFacts,
	condition: Expression | undefined,
	scope: ConditionScope,
):
	| {
			readonly stated: StatedCondition | undefined;
			readonly reasons: readonly [];
	  }
	| {
			readonly stated?: undefined;
			readonly reasons: readonly PlacementIneligibilityReason[];
	  } {
	if (condition === undefined || condition.kind === "match-all")
		return { stated: undefined, reasons: [] };
	const shape = conditionShape(condition);
	const field =
		shape === undefined ? undefined : f.slice.fields[shape.question];
	if (
		shape === undefined ||
		field === undefined ||
		!f.repeatOf.has(shape.question)
	)
		return { reasons: ["condition-shape"] };
	let answer: string | undefined;
	if (shape.value !== undefined) {
		if (shape.value.kind === "literal") {
			if (typeof shape.value.value !== "string")
				return { reasons: ["condition-shape"] };
			answer = shape.value.value;
		} else {
			const [only, ...more] = shape.value.options;
			const option = inlineOptions(field)?.find((o) => o.uuid === only);
			if (
				shape.value.field !== shape.question ||
				more.length > 0 ||
				option === undefined
			)
				return { reasons: ["condition-shape"] };
			answer = option.value;
		}
	}
	const reasons: PlacementIneligibilityReason[] = [];
	if (!STATEABLE_QUESTION_KINDS.has(field.kind))
		reasons.push("condition-question-kind");
	const repeat = f.repeatOf.get(shape.question);
	if (repeat !== undefined && repeat !== scope.repeat)
		reasons.push("condition-question-repeat");
	if (answer?.includes("'")) reasons.push("condition-apostrophe");
	if (
		scope.own &&
		answer !== undefined &&
		(answer.startsWith('"') || answer.endsWith('"'))
	)
		reasons.push("condition-quote-boundary");
	if (shape.value?.kind === "literal" && inlineOptions(field) !== undefined)
		reasons.push("condition-not-a-choice");
	if (reasons.length > 0) return { reasons };
	return {
		stated: {
			question: shape.question,
			...(answer !== undefined && { answer }),
			operator: shape.operator,
		},
		reasons: [],
	};
}

function tagged(
	reasons: readonly PlacementIneligibilityReason[],
	condition?: PlacementIneligibility["condition"],
): PlacementIneligibility[] {
	return reasons.map((reason) =>
		condition !== undefined && reason.startsWith("condition-")
			? { reason, condition }
			: { reason },
	);
}

// ── Case identities ─────────────────────────────────────────────────────

/** Whether `operation` names the case `createUuid` makes: by its target,
 *  a link, or an `id-of` in any of its expressions. */
function namesCase(operation: CaseOperation, createUuid: Uuid): boolean {
	if (operation.target?.kind === "op" && operation.target.opUuid === createUuid)
		return true;
	if (
		(operation.links ?? []).some(
			(link) => link.target?.kind === "op" && link.target.opUuid === createUuid,
		)
	)
		return true;
	const expressions: Expression[] = [
		...slotValues(operation),
		...(operation.writes ?? []).flatMap((write) =>
			write.condition === undefined ? [] : [write.condition],
		),
		...(operation.condition === undefined ? [] : [operation.condition]),
		...(operation.target?.kind === "expression" ? [operation.target.expr] : []),
		...(operation.links ?? []).flatMap((link) =>
			link.target?.kind === "expression" ? [link.target.expr] : [],
		),
	];
	let found = false;
	for (const expression of expressions) {
		// A slot a document still being assembled holds as source text (a
		// fixture parses each slot in place) names no case yet.
		if (typeof expression !== "object") continue;
		walkExpressionNodes(expression, (node) => {
			if (node.kind === "id-of" && node.opUuid === createUuid) found = true;
		});
		if (found) return true;
	}
	return false;
}

/** Whether `operation` updates or closes the case `createUuid` makes. */
function changesCase(operation: CaseOperation, createUuid: Uuid): boolean {
	return (
		(operation.action === "update" || operation.action === "close") &&
		operation.target.kind === "op" &&
		operation.target.opUuid === createUuid
	);
}

/** The form's own case as an operation names it. */
function targetsOwnCase(
	f: CaseSlotFacts,
	target: CaseOperation["target"] | null,
): boolean {
	if (target === undefined || target === null) return false;
	if (f.registration)
		return target.kind === "op" && target.opUuid === f.own?.uuid;
	return target.kind === "session";
}

/**
 * The close that would share each create's basic subcase as its
 * `close_condition`: the first later operation naming the create's case,
 * when that is a close of it with the same `forEach`, a condition stated for
 * a child there, and no Save to Case placement of its own held.
 */
export function sharingCloses(
	f: CaseSlotFacts,
): ReadonlyMap<Uuid, CaseOperation> {
	const sharers = new Map<Uuid, CaseOperation>();
	f.operations.forEach((create, index) => {
		if (
			create.action !== "create" ||
			create.closeAfter === true ||
			f.positionedOperations.has(create.uuid)
		)
			return;
		const next = f.operations
			.slice(index + 1)
			.find((op) => namesCase(op, create.uuid));
		if (
			next === undefined ||
			next.action !== "close" ||
			caseHasSubmittedAttribution(next) ||
			f.positionedOperations.has(next.uuid) ||
			next.closeCondition !== undefined ||
			!changesCase(next, create.uuid) ||
			next.forEach?.repeat !== create.forEach?.repeat ||
			next.placement?.kind === "save-to-case" ||
			stateCondition(f, next.condition, {
				own: false,
				repeat: create.forEach?.repeat,
			}).reasons.length > 0
		)
			return;
		sharers.set(create.uuid, next);
	});
	return sharers;
}

// ── Eligibility, slot by slot ───────────────────────────────────────────

function writesCasePropertyBasicWorkerCannotRead(
	operation: CaseOperation,
): boolean {
	return (operation.writes ?? []).some(
		({ property }) =>
			!BASIC_CASE_PROPERTY_NAME_PATTERN.test(property) &&
			!advancedCasePropertyNeedsAndroid(property),
	);
}

/**
 * Whether a write saves a name Case Management can't save as a leaf of that
 * name (`standardCaseProperties.ts::isHeldOnlyCaseWriteName`, held only where
 * the reading of a Save to Case block marked it): CommCare HQ's build refuses
 * a reserved word among a form's case updates, its own case's, its subcases'
 * and the worker's record's alike
 * (`app_manager/helpers/validators.py::IndexedFormBaseValidator.
 * check_case_properties` over `FormActions.all_property_names`), and writes
 * an update named `name` as the case's name
 * (`app_manager/xform.py::XFormCaseBlock.add_case_updates`).
 */
function writesHeldOnlyCaseWriteName(operation: CaseOperation): boolean {
	return (operation.writes ?? []).some(({ property }) =>
		isHeldOnlyCaseWriteName(property),
	);
}

export const SUBJECT_CANNOT_HOLD: PlacementIneligibility = { reason: "scope" };

export function ownSlotReasons(
	f: CaseSlotFacts,
	operation: CaseOperation,
): PlacementIneligibility[] {
	if (caseHasSubmittedAttribution(operation)) return [SUBJECT_CANNOT_HOLD];
	if (operation.action !== "own") return [SUBJECT_CANNOT_HOLD];
	const reasons: PlacementIneligibility[] = [];
	if (f.severalCases) reasons.push({ reason: "several-cases" });
	reasons.push(
		...tagged(valueReasons(f, slotValues(operation, f), { kind: "none" })),
	);
	if (
		(operation.writes ?? []).some(
			(write) => write.condition !== undefined || write.requiresPresentAnswer,
		)
	)
		reasons.push({ reason: "write-condition" });
	// Case Management can edit Android-readable update keys. Vellum can
	// flag the primary mapping's spelling and still keep it on save.
	if (writesCasePropertyBasicWorkerCannotRead(operation))
		reasons.push({ reason: "basic-property-name" });
	if (writesHeldOnlyCaseWriteName(operation))
		reasons.push({ reason: "reserved-property-name" });
	if ((operation.links ?? []).length > 0) reasons.push({ reason: "links" });
	if (f.registration) {
		reasons.push(
			...tagged(
				stateCondition(f, f.form.openCondition, {
					own: true,
					repeat: undefined,
				}).reasons,
				"open",
			),
		);
		// HQ writes a registration's close as `close_case` on the block it
		// creates the case with, and a Save to Case close would stand before
		// that create, so the close must be stated too.
		reasons.push(
			...tagged(
				stateCondition(f, f.form.closeCondition, {
					own: true,
					repeat: undefined,
				}).reasons,
				"close",
			),
		);
		if (f.operations.some((op) => changesCase(op, operation.uuid)))
			reasons.push({ reason: "case-changed-before-create" });
	}
	return reasons;
}

export function isWorkerRecordUpdate(operation: CaseOperation): boolean {
	return (
		operation.action === "update" && operation.target.kind === "worker-record"
	);
}

export function usercaseSlotReasons(
	f: CaseSlotFacts,
	operation: CaseOperation,
): PlacementIneligibility[] {
	if (caseHasSubmittedAttribution(operation)) return [SUBJECT_CANNOT_HOLD];
	if (!isWorkerRecordUpdate(operation)) return [SUBJECT_CANNOT_HOLD];
	if (operation.forEach !== undefined) return [SUBJECT_CANNOT_HOLD];
	const reasons: PlacementIneligibility[] = tagged(
		valueReasons(f, slotValues(operation, f), { kind: "none" }),
	);
	if (
		operation.condition !== undefined ||
		operation.ownerCondition !== undefined ||
		operation.renameCondition !== undefined ||
		(operation.writes ?? []).some(
			(write) => write.condition !== undefined || write.requiresPresentAnswer,
		)
	)
		reasons.push({ reason: "write-condition" });
	if (writesCasePropertyBasicWorkerCannotRead(operation))
		reasons.push({ reason: "basic-property-name" });
	if (writesHeldOnlyCaseWriteName(operation))
		reasons.push({ reason: "reserved-property-name" });
	return reasons;
}

export interface SubcaseContext {
	readonly ownBasic: boolean;
	readonly sharers: ReadonlyMap<Uuid, CaseOperation>;
}

/**
 * Every condition of the basic subcase slot but the index and the nesting,
 * which read the form's other subcases. A basic subcase writes one `child`
 * index named `parent`: HQ's basic build ignores
 * `OpenSubCaseAction.relationship` (`xform.py::XForm._create_casexml`).
 */
export function subcaseReasons(
	f: CaseSlotFacts,
	operation: CaseOperation,
	context: SubcaseContext,
): PlacementIneligibility[] {
	if (caseHasSubmittedAttribution(operation)) return [SUBJECT_CANNOT_HOLD];
	if (operation.action !== "create") return [SUBJECT_CANNOT_HOLD];
	if (
		operation.retype !== undefined ||
		operation.retypeExpression !== undefined
	)
		return [SUBJECT_CANNOT_HOLD];
	const repeat = operation.forEach?.repeat;
	const reasons: PlacementIneligibility[] = [];
	if (f.severalCases) reasons.push({ reason: "several-cases" });
	if (
		operation.target.kind === "new" &&
		(operation.target.idFrom !== undefined ||
			operation.target.expr !== undefined)
	)
		reasons.push({ reason: "keyed-id" });
	const links = operation.links ?? [];
	const [link] = links;
	if (
		links.length !== 1 ||
		link === undefined ||
		link.relationship !== "child" ||
		!targetsOwnCase(f, link.target)
	)
		reasons.push({ reason: "subcase-link" });
	if (f.registration && !context.ownBasic)
		reasons.push({ reason: "own-not-basic" });
	if (!f.moduleCaseTypes.has(operation.caseType))
		reasons.push({ reason: "subcase-type" });
	reasons.push(
		...tagged(
			valueReasons(f, slotValues(operation, f), { kind: "within", repeat }),
		),
	);
	// HQ's `repeat_context` is where the name's question stands.
	const name =
		operation.name === undefined
			? undefined
			: caseWriteValueField(
					basicCreatedNameCalendarDay(f, operation) ?? operation.name,
				);
	if (name !== undefined && f.repeatOf.get(name.field) !== repeat)
		reasons.push({ reason: "name-repeat" });
	if (
		(operation.writes ?? []).some(
			(write) => write.condition !== undefined || write.requiresPresentAnswer,
		)
	)
		reasons.push({ reason: "write-condition" });
	if (writesCasePropertyBasicWorkerCannotRead(operation))
		reasons.push({ reason: "basic-property-name" });
	if (writesHeldOnlyCaseWriteName(operation))
		reasons.push({ reason: "reserved-property-name" });
	const heldInactive =
		operation.condition?.kind === "match-none" &&
		operation.placement?.kind === "basic" &&
		(operation.placement.slot === "subcase" ||
			operation.placement.slot === "subcase-row");
	if (!heldInactive)
		reasons.push(
			...tagged(
				stateCondition(f, operation.condition, { own: false, repeat }).reasons,
				"operation",
			),
		);
	const sharer = context.sharers.get(operation.uuid);
	if (
		f.operations.some((op) => op !== sharer && changesCase(op, operation.uuid))
	)
		reasons.push({ reason: "case-changed-before-create" });
	return reasons;
}

/**
 * Whether `operation` is the child `planFieldCaseWrite` writes for a field:
 * one `child` link to the own case and a name read bare. In a several-case
 * form such a child keeps its wire: HQ's subcase, which HQ's build skips
 * there, beside an active Save to Case block per selected case.
 */
function isFieldWrittenChild(operation: CaseOperation): boolean {
	const links = operation.links ?? [];
	return (
		operation.action === "create" &&
		links.length === 1 &&
		links[0]?.relationship === "child" &&
		operation.name !== undefined &&
		bareRead(operation.name) !== undefined
	);
}

// ── Save to Case blocks of the own arm and the creates ──────────────────

/** One segment of a Save to Case block's path from its scope: a wrapper
 *  group by purpose, or the block itself. */
export type SaveToCaseBlockSegment =
	| "selected-cases"
	| "selected-case"
	| "operations"
	| "keyed"
	| "condition"
	| "block";

/** A create keyed by an answer that uses a one-row repeat of its own.
 * A selected-case row already has repeat timing. Keep its extra wrapper
 * only when the imported app gave the create one. */
export function isKeyedRootCreate(
	operation: CaseOperation,
	insideSelectedCase = false,
): boolean {
	return (
		operation.action === "create" &&
		operation.forEach === undefined &&
		operation.target.kind === "new" &&
		operation.target.idFrom !== undefined &&
		(!insideSelectedCase ||
			(operation.placement?.kind === "save-to-case" &&
				operation.placement.path.length === 5))
	);
}

/**
 * The wrappers of the own arm's block or a create's, from its scope: a
 * create's condition is its block's own `relevant`, so it takes no
 * condition group.
 */
export function ownOrCreateBlockShape(
	f: CaseSlotFacts,
	operation: CaseOperation,
): readonly SaveToCaseBlockSegment[] {
	if (operation.action === "own")
		return f.severalCases
			? ["selected-cases", "selected-case", "operations", "condition", "block"]
			: ["operations", "block"];
	const insideSelectedCase =
		f.severalCases && caseOperationRunsPerSelectedCase(operation);
	return [
		...(insideSelectedCase
			? (["selected-cases", "selected-case"] as const)
			: []),
		"operations",
		...(isKeyedRootCreate(operation, insideSelectedCase)
			? (["keyed"] as const)
			: []),
		"block",
	];
}

/** Why a held Save to Case placement no longer expresses the own arm or a
 *  create (`placement.ts::saveToCaseReasons` for these two subjects). */
function ownOrCreateSaveToCaseReasons(
	f: CaseSlotFacts,
	operation: CaseOperation,
	placement: SaveToCasePlacement,
): PlacementIneligibility[] {
	const reasons: PlacementIneligibility[] = [];
	const writes = operation.writes ?? [];
	if (operationSavesOnlyChanged(operation))
		reasons.push({ reason: "only-if-changed" });
	if (writes.some((write) => write.via !== undefined))
		reasons.push({ reason: "via" });
	if (!saveToCasePlacementHasScope(f, placement, operation.forEach?.repeat))
		reasons.push({ reason: "scope" });
	if (placement.path.length !== ownOrCreateBlockShape(f, operation).length)
		reasons.push({ reason: "block-shape" });
	return reasons;
}

export function saveToCasePlacementHasScope(
	f: CaseSlotFacts,
	placement: SaveToCasePlacement,
	repeat: Uuid | undefined,
): boolean {
	if (placement.repeat !== repeat) return false;
	const parent = placement.parent;
	if (parent === undefined) return true;
	const field = f.slice.fields[parent];
	return (
		(field?.kind === "group" || field?.kind === "section") &&
		f.repeatOf.has(parent) &&
		f.repeatOf.get(parent) === repeat
	);
}

function keepsHeldSaveToCase(
	f: CaseSlotFacts,
	operation: CaseOperation,
	held: CasePlacement | undefined,
): boolean {
	return (
		held?.kind === "save-to-case" &&
		ownOrCreateSaveToCaseReasons(f, operation, held).length === 0
	);
}

// ── The choice ──────────────────────────────────────────────────────────

/** One basic subcase of a form, in `subcases` index order. */
export interface PlannedBasicSubcase {
	readonly operationUuid: Uuid;
	readonly index: number;
	/** Written at its repeat row's own `case`: the repeat holds no other. */
	readonly row: boolean;
	/** A field-written child of a several-case form kept as HQ's subcase,
	 *  which HQ's build skips there, beside an active Save to Case block. */
	readonly inSource: boolean;
}

/** Where the own arm or a create is kept: a basic slot (`held` where its
 *  stored placement is that slot), or Save to Case (`held` where its stored
 *  block still expresses it). */
export type SlotChoice =
	| { readonly kind: "basic"; readonly held: boolean }
	| { readonly kind: "save-to-case"; readonly held: boolean };

export interface BasicCaseSlots {
	readonly own: SlotChoice | undefined;
	readonly ownBasic: boolean;
	/** Each create's choice, by operation uuid. */
	readonly creates: ReadonlyMap<Uuid, SlotChoice>;
	readonly subcases: readonly PlannedBasicSubcase[];
	readonly sharers: ReadonlyMap<Uuid, CaseOperation>;
}

export interface BasicCaseSlotOptions {
	/** Operations kept out of every basic slot. */
	readonly exclude?: ReadonlySet<Uuid>;
	/** Plans this operation in a basic slot where it is eligible, whatever
	 *  the exclusions say. */
	readonly forceBasic?: Uuid;
	/**
	 * The creates an after-submit link carries into another form
	 * (`lib/commcare/formLinkProjection.ts::linkCarriedCreates`, which the
	 * domain cannot read). A Save to Case block gives a case no session
	 * value, so a held block no longer expresses one of these.
	 */
	readonly carried?: ReadonlySet<Uuid>;
}

/**
 * The case type HQ's basic actions write for a module
 * (`form.get_case_type()`): the module's, where it has cases at all.
 */
export function moduleCaseTypeForActions(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): string {
	const route = doc.modules[moduleUuid];
	const owner = route?.formsFromMenu?.menuUuid ?? moduleUuid;
	const mod = doc.modules[owner];
	if (mod === undefined || !mod.caseType) return "";
	const formUuids = doc.formOrder[owner] ?? [];
	const hasCases =
		moduleHasCaseListMenuItem(mod) ||
		formUuids.some((formUuid) => doc.forms[formUuid]?.type !== "survey");
	return hasCases ? mod.caseType : "";
}

/**
 * Whether a menu listing another menu's forms can hold deep links of its own
 * to single forms. CommCare HQ's menu settings page always sends those links
 * with a save but shows the deep link field its save reads beside them only
 * on a menu that tracks cases (`views/modules.py`, `show_advanced_settings`
 * is false for `is_surveys`; `edit_module_attr` then reads the absent
 * `session_endpoint_id` and fails), so on a menu listing the forms of a menu
 * with no case type no save of its settings in CommCare HQ would succeed.
 */
export function listedFormLinksSavable(
	doc: BlueprintDoc,
	routeUuid: Uuid,
): boolean {
	const route = doc.modules[routeUuid];
	if (!route?.formsFromMenu) return true;
	// HQ's `is_surveys` reads the stored `case_type` of the menu listed
	// (`ShadowModule.case_type` is its source's), and a menu uploads its own
	// case type, a survey-only menu's included (`expander.ts`), so a typed
	// menu whose forms are all surveys still takes these links.
	return Boolean(doc.modules[route.formsFromMenu.menuUuid]?.caseType);
}

/**
 * Which of `formUuid`'s own arm and creates take a basic slot. A held basic
 * slot whose index or nesting no longer holds is chosen as if unheld, and an
 * unheld subcase whose `subcase_<i>` an author's name takes falls to Save to
 * Case (`appendedNameTaken`); either can change how many subcases there are,
 * so the choice runs until it settles.
 */
export function basicCaseSlots(
	doc: BlueprintDoc,
	formUuid: Uuid,
	options: BasicCaseSlotOptions = {},
): BasicCaseSlots {
	return slotPlanOf(caseSlotFacts(doc, formUuid), options);
}

/** Every option a slot plan reads, as one key part: the exclusions and the
 *  carried creates in sorted order, and the forced operation. */
function slotPlanOptionsKey(options: BasicCaseSlotOptions): string {
	const extra = [...(options.exclude ?? [])].sort();
	const carried = [...(options.carried ?? [])].sort();
	return `${extra.join(",")}\u0000${options.forceBasic ?? ""}\u0000${carried.join(",")}`;
}

/** One plan per form's facts and options (`answers.ts::answerOverBy`): the
 *  facts are all a plan reads, so a form whose facts an edit elsewhere left
 *  as they were keeps its plans. */
const slotPlanOf = answerOverBy(
	"basic case slots",
	(options: BasicCaseSlotOptions) => slotPlanOptionsKey(options),
	deriveBasicCaseSlots,
);

function deriveBasicCaseSlots(
	f: CaseSlotFacts,
	options: BasicCaseSlotOptions,
): BasicCaseSlots {
	const extra = [...(options.exclude ?? [])].sort();
	const carried = options.carried ?? new Set<Uuid>();
	const exclude = new Set(extra);
	// Entry projections ask directly for the slots, before a caller can
	// supply the writer's exclusions. A block never takes an opening slot.
	for (const operation of f.operations)
		if (needsCaseBlock(operation) || f.positionedOperations.has(operation.uuid))
			exclude.add(operation.uuid);
	const excluded = (uuid: Uuid) =>
		options.forceBasic !== uuid && exclude.has(uuid);

	let own: SlotChoice | undefined;
	if (f.own !== undefined) {
		const op = f.own;
		const eligible = ownSlotReasons(f, op).length === 0;
		if (op.placement?.kind === "basic" && op.placement.slot === "own")
			own = eligible
				? { kind: "basic", held: true }
				: { kind: "save-to-case", held: false };
		else if (!carried.has(op.uuid) && keepsHeldSaveToCase(f, op, op.placement))
			own = { kind: "save-to-case", held: true };
		else
			own =
				!excluded(op.uuid) && eligible
					? { kind: "basic", held: false }
					: { kind: "save-to-case", held: false };
	}
	const ownBasic = own?.kind === "basic";

	const sharers = sharingCloses(f);
	const context: SubcaseContext = { ownBasic, sharers };
	const creates = f.operations.filter((op) => op.action === "create");
	const demoted = new Set<Uuid>();
	// The unheld creates whose `subcase_<i>` an author's name takes.
	const nameTaken = new Set<Uuid>();
	type CreateChoice =
		| {
				readonly kind: "basic";
				readonly held?: CasePlacement;
				readonly inSource: boolean;
		  }
		| { readonly kind: "save-to-case"; readonly held: boolean };
	const choose = (op: CaseOperation): CreateChoice => {
		const held = demoted.has(op.uuid) ? undefined : op.placement;
		if (f.positionedOperations.has(op.uuid))
			return { kind: "save-to-case", held: held?.kind === "save-to-case" };
		if (held?.kind === "basic") {
			if (
				(held.slot === "subcase" || held.slot === "subcase-row") &&
				subcaseReasons(f, op, context).length === 0
			)
				return { kind: "basic", held, inSource: false };
		} else if (!carried.has(op.uuid) && keepsHeldSaveToCase(f, op, held))
			return { kind: "save-to-case", held: true };
		if (excluded(op.uuid) || nameTaken.has(op.uuid))
			return { kind: "save-to-case", held: false };
		if (subcaseReasons(f, op, context).length === 0)
			return { kind: "basic", inSource: false };
		// A field-written child of a several-case form keeps its wire (part
		// 01 departure 27): its subcase stays in `subcases` and its create is
		// a block in the source. The inert subcase carries no close, so
		// nothing shares its place.
		if (
			f.severalCases &&
			isFieldWrittenChild(op) &&
			subcaseReasons(f, op, { ownBasic, sharers: new Map() }).every(
				(r) => r.reason === "several-cases",
			)
		)
			return { kind: "basic", inSource: true };
		return { kind: "save-to-case", held: false };
	};
	let choices = new Map<Uuid, CreateChoice>();
	let subcases: PlannedBasicSubcase[] = [];
	for (;;) {
		choices = new Map(creates.map((op) => [op.uuid, choose(op)]));
		const basic = creates.filter(
			(op) => choices.get(op.uuid)?.kind === "basic",
		);
		const k = basic.length;
		const perRepeat = new Map<Uuid, number>();
		for (const op of basic) {
			const repeat = op.forEach?.repeat;
			if (repeat !== undefined)
				perRepeat.set(repeat, (perRepeat.get(repeat) ?? 0) + 1);
		}
		const isRow = (op: CaseOperation) =>
			op.forEach !== undefined && perRepeat.get(op.forEach.repeat) === 1;
		const heldIndex = (op: CaseOperation): number | undefined => {
			const choice = choices.get(op.uuid);
			return choice?.kind === "basic" &&
				choice.held?.kind === "basic" &&
				choice.held.slot === "subcase"
				? choice.held.index
				: undefined;
		};
		const claims = new Map<number, number>();
		for (const op of basic) {
			const index = heldIndex(op);
			if (index !== undefined) claims.set(index, (claims.get(index) ?? 0) + 1);
		}
		let changed = false;
		for (const op of basic) {
			const choice = choices.get(op.uuid);
			if (choice?.kind !== "basic" || choice.held?.kind !== "basic") continue;
			const failed =
				choice.held.slot === "subcase-row"
					? !isRow(op)
					: choice.held.slot === "subcase" &&
						(isRow(op) ||
							choice.held.index >= k ||
							(claims.get(choice.held.index) ?? 0) > 1);
			if (failed) {
				demoted.add(op.uuid);
				changed = true;
			}
		}
		if (changed) continue;
		// Held indices keep theirs; the rest take the free indices lowest
		// first, in array order, row subcases included.
		const taken = new Set<number>();
		const indexOf = new Map<Uuid, number>();
		for (const op of basic) {
			const index = heldIndex(op);
			if (index !== undefined) {
				indexOf.set(op.uuid, index);
				taken.add(index);
			}
		}
		let next = 0;
		for (const op of basic) {
			if (indexOf.has(op.uuid)) continue;
			while (taken.has(next)) next++;
			indexOf.set(op.uuid, next);
			taken.add(next);
		}
		// An unheld subcase HQ's build appends as `subcase_<i>` where an
		// author's name stands takes Save to Case (`appendedNameTaken`), and
		// the indices are chosen again without it. A held one keeps its index.
		for (const op of basic) {
			const choice = choices.get(op.uuid);
			if (
				choice?.kind !== "basic" ||
				choice.held !== undefined ||
				choice.inSource ||
				isRow(op)
			)
				continue;
			const index = indexOf.get(op.uuid) ?? 0;
			if (appendedNameTaken(f, subcaseBlockName(index), op.forEach?.repeat)) {
				nameTaken.add(op.uuid);
				changed = true;
			}
		}
		if (changed) continue;
		subcases = basic
			.map((op) => {
				const choice = choices.get(op.uuid) as Extract<
					CreateChoice,
					{ kind: "basic" }
				>;
				return {
					operationUuid: op.uuid,
					index: indexOf.get(op.uuid) ?? 0,
					row: isRow(op),
					inSource: choice.inSource,
				};
			})
			.sort((a, b) => a.index - b.index);
		break;
	}
	const createChoices = new Map<Uuid, SlotChoice>(
		[...choices].map(([uuid, choice]) => [
			uuid,
			choice.kind === "basic"
				? { kind: "basic", held: choice.held !== undefined }
				: { kind: "save-to-case", held: choice.held },
		]),
	);
	const result: BasicCaseSlots = {
		own,
		ownBasic,
		creates: createChoices,
		subcases,
		sharers,
	};
	return result;
}

/**
 * Whether the entry of `formUuid`, a registration, gives the case it
 * creates a session value: HQ's entry carries `case_id_new_<type>_0` only
 * where `open_case` is active, which is where the own arm takes the basic
 * slot. Elsewhere the own case's id is minted inside its Save to Case block
 * and no session value holds it.
 */
export function registrationMintsOwnCaseId(
	doc: BlueprintDoc,
	formUuid: Uuid,
): boolean {
	const form = doc.forms[formUuid];
	if (form === undefined || form.type !== "registration") return false;
	const moduleUuid = owningModule(doc, formUuid);
	if (moduleUuid === undefined || !doc.modules[moduleUuid]?.caseType)
		return false;
	const slots = basicCaseSlots(doc, formUuid);
	return slots.own !== undefined && slots.ownBasic;
}

/**
 * The case types of the children a form creates outside a repeat that its
 * entry gives a session value, in `subcases` index order: CommCare HQ's
 * basic subcases at the form root (`subcase_<i>`, each given its id datum),
 * the inert subcase of a several-case form's field-written child included.
 */
export function rootBasicSubcaseCreates(
	doc: BlueprintDoc,
	formUuid: Uuid,
): readonly {
	readonly operationUuid: Uuid;
	readonly caseType: string;
	readonly index: number;
}[] {
	const f = caseSlotFacts(doc, formUuid);
	const byUuid = new Map(f.operations.map((op) => [op.uuid, op]));
	return basicCaseSlots(doc, formUuid).subcases.flatMap((subcase) => {
		const op = byUuid.get(subcase.operationUuid);
		return op === undefined ||
			op.action !== "create" ||
			op.forEach !== undefined
			? []
			: [
					{
						operationUuid: op.uuid,
						caseType: op.caseType,
						index: subcase.index,
					},
				];
	});
}

/**
 * Whether the held Save to Case block of the own arm or a create still
 * expresses it (`lib/commcare/placement.ts::saveToCaseReasons` for these two
 * subjects). The advanced procedure keeps such a block before it tries an
 * open action (`advancedEntryDatums.ts::advancedEntryActions`).
 */
export function heldOwnOrCreateBlockExpresses(
	f: CaseSlotFacts,
	operation: CaseOperation,
): boolean {
	return keepsHeldSaveToCase(f, operation, operation.placement);
}
