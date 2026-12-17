/**
 * Hidden Value and case-property type inference: one least fixpoint per
 * document over four facts.
 *
 * - `H`: each Hidden Value's data type, from the type of its `calculate`, else
 *   its `default_value`, checked in its real slot.
 * - `P`: each `(caseType, property)` type: declared, else the one type its
 *   visible and case-operation writers agree on, else the one its Hidden
 *   Value writers agree on (`ruleSets.ts::agreedStorageType`: `int` and
 *   `decimal` agree on `decimal`, `text` and `single_select` on `text`). A
 *   case change's write whose whole value is a question's answer, a bare read
 *   of it or the `capture-link` of a capture, is that question's write: a
 *   visible question's kind types the property, and a Hidden Value is the
 *   typed writer of the first property it saves to. Writers that agree on no
 *   one type, a Hidden Value whose results do not, or Hidden Values that do
 *   not fit what the property's other writers agree on, are saved as text
 *   where every type is one text holds (`ruleSets.ts::joinsAsText`).
 *   A receiving question casts the particular value it opens on.
 * - `O`: each case-operation write's opinion: its destination's type when the
 *   value is write-assignable to it (`ruleSets.ts::isWriteAssignable`), else
 *   the value's type.
 * - `C`: the Hidden Values whose date and time may hold only its day.
 *
 * **Concrete opinions only.** Each pass types expressions over a catalog that
 * drops every property no fact types yet, so an untyped property read is
 * unknown, never text: a copy chain resolves once a real writer's opinion
 * arrives and a cycle stays unknown. The checker's comparison verdicts still
 * read an untyped property as text; inference and writer agreement do not.
 * The document cache never sees a Project's data tables. An opening-day
 * assignment can ask separately for the answers under its column types.
 *
 * **What Core holds.** A Hidden Value can declare its answer type. Its automatic bind is `xsd:dateTime` when its write
 * destination is a date and time (`fieldValueType`), else `xsd:string`. A
 * `calculate` is stored by `Recalculate.java::wrapData`: text stays
 * `StringData` under any bind, a number becomes `IntegerData`/`DecimalData`
 * whatever the bind, a `Boolean` `BooleanData`, and a `Date` `DateTimeData`
 * only under `xsd:dateTime`, otherwise `DateData`, whose `init()` rounds it
 * to the device's day. A `default_value` is a setvalue
 * (`SetValueAction.java::processAction`), which casts the wrapped value's text
 * through the bind's own answer class: `StringData` under `xsd:string`, so a
 * `Date` there keeps only `YYYY-MM-DD`, and `DateTimeData` under
 * `xsd:dateTime`. A copy of a value whose clock is gone cannot restore it,
 * whatever the copy's bind.
 *
 * Kept for the document in the table of answers (`answers.ts`); never
 * persisted.
 */

import { entryOperationCaseType } from "../advancedEntryDatums";
import { ancestorWalk } from "../advancedModule";
import { advancedCaseBlockName } from "../advancedTags";
import {
	answerOver,
	answerOverBy,
	documentAnswer,
	documentAnswerBy,
	partAnswer,
} from "../answers";
import { caseTypesWithRelations } from "../appCaseRelations";
import type { BlueprintDoc, CaseProperty, CaseType } from "../blueprint";
import { hasCarryingEntry, linkTypesDependOnLayout } from "../caseLinkOwners";
import { fieldPreload } from "../casePreload";
import {
	CASTING_PROPERTY_TYPES,
	type CasePropertyDataType,
	NUMERIC_DATA_TYPES,
} from "../casePropertyTypes";
import { declaredCaseRelations } from "../caseRelations";
import {
	declaredTextBesideNumber,
	possibleCaseOperationWriteTypes,
	severalTypesOfBlockWrites,
} from "../caseTypeFormula";
import {
	caseDataTypeForFieldKind,
	casePropertyIn,
	caseTypeIn,
} from "../caseTypes";
import {
	caseWriteCalendarDayRead,
	fieldCaseWriteViews,
} from "../caseWriteViews";
import { formOfField } from "../fieldForm";
import type { Field, HiddenField } from "../fields";
import { fieldValueType, keepsHiddenClock } from "../fieldValueType";
import { visitHeldFields } from "../fieldWalk";
import { firstModulesListingForms } from "../formMembership";
import { openingAssignmentPropertyType } from "../formOpeningAssignments";
import { type FormSlice, formSliceOf } from "../formSlice";
import {
	type CaseOperation,
	type CaseWriteKey,
	type Form,
	orderedCaseOperations,
	RESERVED_CASE_OPERATION_TYPES,
} from "../forms";
import { declaresAndroid } from "../platforms";
import { proseText } from "../prose";
import {
	CASE_DEVICE_NAME_PROPERTY,
	CASE_LOCATION_PROPERTY,
	CASE_OPENED_DAY_PROPERTY,
	isSavedCaseMetadataWrite,
	isStandardCaseListProperty,
	isWritableStandardCaseProperty,
	STANDARD_CASE_LIST_PROPERTY_DATA_TYPES,
	standardCasePropertyDisplayLabel,
} from "../standardCaseProperties";
import { USERCASE_CASE_TYPE, usercaseCaseType } from "../usercase";
import type { Uuid } from "../uuid";
import { caseWriteNumberText } from "./caseWriteNumberText";
import { fixedChoiceText } from "./choiceValue";
import {
	type ExpressionFacts,
	inferenceFieldContext,
	type LookupTypeIndex,
	recordQueryContext,
	untypedExpressionFacts,
} from "./context";
import { isInstantText, isIsoDateText } from "./datePattern";
import { literalInstantMicros } from "./instantOperand";
import { EMPTY_LOOKUP_TYPES, isLookupTypeSnapshot } from "./lookupTypes";
import { nearestOpeningTime, nextOpeningTriggers } from "./openingTriggers";
import { resolveRelationDestination } from "./relationDestination";
import {
	agreedStorageType,
	calculatedAssignmentType,
	isAnswerWriteAssignable,
	isWriteAssignable,
	joinsAsText,
} from "./ruleSets";
import {
	ANY_TYPE,
	type CheckPath,
	caseAssignmentErrors,
	copiedNumericOutput,
	inferRecordQuery,
	isValueStorageAssignable,
	type NodeType,
	numericCopyDestination,
	type ScalarHeld,
	scalarDataType,
	typeOf,
	visitAssignmentOutputs,
} from "./typeChecker";
import { type Expression, isExpression, type Term } from "./types";
import { walkExpressionTerms } from "./walk";

/** The primary slot for typing. When both exist, also account for a
 * starting answer a setvalue can capture or a row insertion can keep. */
export type HiddenValueSource = "calculate" | "default_value";

/** One value a Hidden Value can end with: a branch of `if`, `switch` or
 * `coalesce`, or the whole expression. */
export interface HiddenWriterOutput {
	/** The output's path inside the value expression (`[]` for the whole). */
	readonly path: CheckPath;
	/** Its concrete type. Undefined for a blank `''` (Core stores no value,
	 * `Recalculate.wrapData`) or a type nothing decides. */
	readonly type: CasePropertyDataType | undefined;
	/** A blank `''` literal, which fits every destination. */
	readonly blank: boolean;
	/** Text known to be an ISO day, which a date destination also takes
	 * (`ruleSets.ts::isWriteAssignable`). */
	readonly isoDateText: boolean;
	/** The output is a date and time whose clock may be gone. */
	readonly clockLost: boolean;
}

/** The original storage results of a calculated answer. A yes or no keeps
 * its native truth in the form and submits the digits 1 or 0. */
interface SubmittedOutput extends HiddenWriterOutput {
	readonly held: ScalarHeld | undefined;
	/** A literal or fixed-format instant that a later setvalue can parse.
	 * It gives ordinary text no permission to write a case date. */
	readonly castText?: "date" | "datetime";
	/** Only for hand-back. Keep the earlier representation beside the
	 * current one, without carrying the chain of questions it came through. */
	readonly previousCast?: CastInput;
	/** A submitted truth digit fits a number but cannot declare one. */
	readonly truthDigit?: true;
	/** A choice calculation can supply an answer even when this branch
	 * has no read type. Keep the actual submitted alternative too. */
	readonly choice?: "single_select" | "multi_select";
}

type SubmittedOutputs = ReadonlyMap<Uuid, readonly SubmittedOutput[]>;

/** A list stores a returned choice answer as its tokens. Other casts
 * still have to accept the value the worker actually submitted. */
export function storageOutput(
	output: SubmittedOutput,
	destination?: CasePropertyDataType,
): SubmittedOutput {
	return output.choice &&
		(destination === undefined || destination === "multi_select")
		? { ...output, type: output.choice, isoDateText: false }
		: output;
}

/** A calculated truth value has no case type of its own. For a write of
 * the whole answer, use the digit Core submits even if the first property
 * has given the field a different type. */
export function submitsBoolean(outputs: readonly SubmittedOutput[]): boolean {
	return (
		outputs.some(({ held, blank }) => !blank && held === "boolean") &&
		outputs.every(({ held, blank }) => blank || held === "boolean")
	);
}

/** A Hidden Value that writes a case property, as its writer. */
export interface HiddenOpinion {
	readonly field: Uuid;
	/** The form it belongs to; absent for a field no form holds. */
	readonly form: Uuid | undefined;
	readonly caseType: string;
	readonly property: string;
	/** This write can save its text beside a declared number. */
	readonly textBesideNumber?: true;
	readonly source: HiddenValueSource | undefined;
	readonly outputs: readonly HiddenWriterOutput[];
	/** Every nonblank calculation result is held as a native date. */
	readonly holdsCalendarValues: boolean;
	/** The agreed type of its typed outputs, `int` and `decimal` agreeing on
	 * `decimal` and `text` and `single_select` on `text`; undefined when it
	 * has none or they disagree. A starting value that reads the case,
	 * `#case/<property>`, types as that property, as every read of it does. */
	readonly opinion: CasePropertyDataType | undefined;
	/** Its typed outputs name more than one type. */
	readonly outputsDisagree: boolean;
	/** The type of its whole value, as the checker infers it in its slot:
	 * undefined where nothing types it or its results don't agree on one. */
	readonly wholeType: CasePropertyDataType | undefined;
}

/** Where a property's agreed type comes from. */
export type PropertyTypeOrigin =
	/** Writers that agree on no one type, saved as text
	 * (`ruleSets.ts::joinsAsText`). */
	| {
			readonly kind: "joined";
			readonly types: readonly CasePropertyDataType[];
	  }
	| { readonly kind: "declared" }
	| { readonly kind: "standard" }
	/** The visible question whose kind sets it (the first such writer). */
	| { readonly kind: "field"; readonly field: Uuid }
	/** The case operation whose write sets it (the first such writer). */
	| {
			readonly kind: "operation";
			readonly form: Uuid;
			readonly operation: Uuid;
	  }
	/** Hidden Value writers alone, which agree. */
	| { readonly kind: "hidden"; readonly fields: readonly Uuid[] };

export interface PropertyAgreement {
	/** Undefined when nothing decides it or its writers disagree. */
	readonly type: CasePropertyDataType | undefined;
	readonly origin: PropertyTypeOrigin | undefined;
	/** Its visible or case-operation writers name types no one type stores,
	 * which their own rules report; Hidden Values then hold no opinion of
	 * their own. */
	readonly writersDisagree?: true;
	/** The question whose starting value is this property's value under an
	 * answer class that casts it. Its cast can fail on a particular value
	 * even when the property's writers can share text storage. */
	readonly castBy?: CastingReader;
}

/** A field whose starting value is a property's value, read through an
 * answer class that casts text (`CASTING_PROPERTY_TYPES`). */
export interface CastingReader {
	readonly field: Uuid;
	readonly type: CasePropertyDataType;
}

export interface ExpressionInference {
	/** The effective catalog: declared properties, untyped ones filled from
	 * `P`, the standard properties, and properties only writers name. Only
	 * declared case types appear. */
	readonly caseTypes: readonly CaseType[];
	/** The worker case as affected by each entry's actual operation destinations. */
	readonly workerCaseType: CaseType;
	/** `H`: a Hidden Value's data type. One that writes a property takes the
	 * property's type where its expression's type is unknown or
	 * storage-assignable to it; otherwise its expression's type, yes/no
	 * results excluded. Absent is unknown. */
	readonly hiddenTypes: ReadonlyMap<Uuid, CasePropertyDataType>;
	/** What Core holds for each Hidden Value (module header). */
	readonly hiddenHeld: ReadonlyMap<Uuid, ScalarHeld>;
	/** `C`: Hidden Values whose date and time may hold only its day. */
	readonly clockLost: ReadonlySet<Uuid>;
	/** Every concrete opinion of every writer kind, by case type and
	 * property: visible kinds, case operations, and Hidden Values. Each one's
	 * opinion is the property's agreed type where its kind or value is
	 * storage-assignable to it, so a writer that agrees adds no type. A visible
	 * kind or an operation's value that does not fit adds its own type; a
	 * Hidden Value's adds none, since `HIDDEN_VALUE_WRITER_TYPE_MISMATCH`
	 * reports it. A property no fact types takes every writer's own type. */
	readonly writerOpinions: ReadonlyMap<
		string,
		ReadonlyMap<string, ReadonlySet<CasePropertyDataType>>
	>;
	/** `P` with its origin, for every written or declared property. */
	readonly propertyTypes: ReadonlyMap<
		string,
		ReadonlyMap<string, PropertyAgreement>
	>;
	/** Every Hidden Value that writes a case property. */
	readonly hiddenOpinions: ReadonlyMap<Uuid, HiddenOpinion>;
	/** Includes calculations used only as branches of other writes. */
	readonly submittedOutputs: SubmittedOutputs;
	/** Each failed setvalue and the field it fills. An earlier problem
	 * on that field cannot excuse a different assignment at hand-back. */
	readonly invalidStartingCasts?: ReadonlyMap<string, Uuid>;
	readonly castInputs?: ReadonlyMap<Uuid, HiddenAnalysis>;
}

/** Why a Hidden Value writer disagrees with the property it writes. */
export type HiddenWriterFindingReason =
	/** An output is not write-assignable to the property's type, one every
	 * result must fit (`FITTED_PROPERTY_TYPES`); or, for any other type, the
	 * whole value is not. */
	| "type"
	/** An output whose clock may be gone writes a date-and-time property. */
	| "clock-lost"
	/** Only Hidden Values type the property, and they (or this one's own
	 * outputs) name different types, one of them a type a question casts. */
	| "hidden-disagreement";

export interface HiddenWriterFinding {
	readonly reason: HiddenWriterFindingReason;
	/** The offending output's path inside the value expression. */
	readonly path: CheckPath;
	/** The output's type, where it has one. */
	readonly type?: CasePropertyDataType;
}

export interface HiddenWriterVerdict {
	readonly writer: HiddenOpinion;
	/** The property's agreed type and its origin. */
	readonly property: PropertyAgreement;
	readonly findings: readonly HiddenWriterFinding[];
}

/**
 * Every fact inference decides for `doc`, kept for the document
 * (`answers.ts::documentAnswer`). Inference types each Hidden Value over its
 * provisional facts, so a derivation that asks for the document's own
 * inferred facts while they are being worked out is refused.
 */
export const inferExpressionTypes = documentAnswer(
	"expression inference",
	(doc: BlueprintDoc): ExpressionInference => new Inference(doc).run(),
	{
		onReentry: () => {
			throw new Error(
				"Expression inference read the document's own inferred facts while computing them. Inference must type each Hidden Value over its provisional facts.",
			);
		},
	},
);

type OpeningDayAnswerFacts = Pick<
	ExpressionFacts,
	"caseTypes" | "hiddenTypes" | "hiddenHeld" | "submittedOutputs" | "clockLost"
> & {
	readonly invalidStartingCasts: ReadonlyMap<string, Uuid>;
	readonly castInputs?: ReadonlyMap<Uuid, HiddenAnalysis>;
};

function deriveOpeningDayAnswers(
	doc: BlueprintDoc,
	tables: LookupTypeIndex,
): OpeningDayAnswerFacts {
	const {
		caseTypes,
		hiddenTypes,
		hiddenHeld,
		submittedOutputs,
		clockLost,
		invalidStartingCasts = new Map<string, Uuid>(),
		castInputs,
	} = tables === EMPTY_LOOKUP_TYPES
		? inferExpressionTypes(doc)
		: new Inference(doc, tables).run();
	return {
		caseTypes,
		hiddenTypes,
		hiddenHeld,
		submittedOutputs,
		clockLost,
		invalidStartingCasts,
		castInputs,
	};
}

/** An older bad start can be left alone during hand-back. When both
 * snapshots have a failed cast, carry changed and unchanged inputs
 * separately through copies. This costs one extra pass only in that case.
 * In particular, two branches that now give Text can have given different
 * answers before the transfer. */
export function openingCastFailures(
	after: OpeningDayAnswerFacts,
	before?: OpeningDayAnswerFacts,
): ReadonlyMap<string, Uuid> {
	if (!after.castInputs || !before?.castInputs)
		return after.invalidStartingCasts;
	const failures = new Map<string, Uuid>();
	submittedOutputs(after.castInputs, failures, before.castInputs);
	return failures;
}

const openingDayAnswers = documentAnswerBy(
	"opening day answer facts",
	(tables: LookupTypeIndex) => tables,
	deriveOpeningDayAnswers,
);

/** A column can reach an opening date through a Hidden Value or a property
 * another form saves. Keep that snapshot's effective catalog together with
 * its answers, separate from the document's ordinary expression facts. */
export function openingDayAnswerFacts(
	doc: BlueprintDoc,
	tables: LookupTypeIndex,
): OpeningDayAnswerFacts {
	return isLookupTypeSnapshot(tables)
		? openingDayAnswers(doc, tables)
		: deriveOpeningDayAnswers(doc, tables);
}

/** A superset of every field uuid inference reads a position of. */
const EVERY_FIELD = "\u0000every-field";
const namedByInference = documentAnswer(
	"strings named by inference",
	(doc: BlueprintDoc): ReadonlySet<string> => {
		const named = new Set<string>();
		// A Hidden Value reading a generated node is typed through another slot
		// (a repeat's count, a Connect value) that may read any field.
		if (
			Object.values(doc.fields).some(
				(field) =>
					field.kind === "hidden" &&
					(readsGeneratedNode(field.calculate) ||
						readsGeneratedNode(field.default_value)),
			)
		)
			named.add(EVERY_FIELD);
		const visit = (value: unknown): void => {
			if (typeof value === "string") named.add(value);
			else if (Array.isArray(value)) for (const item of value) visit(item);
			else if (typeof value === "object" && value !== null)
				for (const item of Object.values(value)) visit(item);
		};
		for (const field of Object.values(doc.fields))
			if (field.kind === "hidden") {
				visit(field.calculate);
				visit(field.default_value);
			}
		for (const form of Object.values(doc.forms)) {
			for (const { writes, ...operation } of form.caseOperations ?? []) {
				visit(operation);
				for (const { value, ...attributes } of writes ?? []) {
					visit(attributes);
					// A whole answer types its property by field kind alone.
					// Hidden Values still need their own context, and the slot
					// checker still judges whether the write reads one answer.
					if (
						attributes.reservedName ||
						value.kind !== "term" ||
						value.term.kind !== "field" ||
						!writerOfValue(doc, value)
					)
						visit(value);
				}
			}
		}
		return named;
	},
);

/** Can the move be judged with the saved expression facts? A move can
 * change a Hidden Value's context, a writer's repeat or which case receives
 * a link. A root question can also displace an Android load's generated tag. */
export function moveKeepsExpressionFacts(
	moved: BlueprintDoc,
	subtree: ReadonlySet<Uuid>,
	toParentUuid: Uuid,
): boolean {
	const [first] = subtree;
	const form = first && formOfField(moved, first);
	if (
		!form ||
		linkTypesDependOnLayout(moved.forms[form].caseOperations ?? []) ||
		hasCarryingEntry(moved, form)
	)
		return false;
	if (
		moved.forms[form].caseSelections === undefined &&
		(moved.fieldParent[first] === form || toParentUuid === form) &&
		moved.fields[first]?.id.startsWith(advancedCaseBlockName("")) &&
		declaresAndroid(moved)
	)
		return false;
	const named = namedByInference(moved);
	for (const uuid of subtree) {
		const field = moved.fields[uuid];
		if (
			field === undefined ||
			field.kind === "hidden" ||
			named.has(uuid) ||
			named.has(EVERY_FIELD)
		)
			return false;
	}
	return true;
}

/**
 * The expression facts that can reach another form or module include each
 * catalog property's existence and type, the destinations of every named
 * link, the parent link each form read follows, each writing Hidden Value's
 * data type, held class and clock, and every writer opinion. A change to any
 * of them needs a whole-app check. Kept for the document
 * (`answers.ts::documentAnswer`).
 */
export const inferenceFingerprint = documentAnswer(
	"inference fingerprint",
	(doc: BlueprintDoc): string => {
		const inference = inferExpressionTypes(doc);
		const sorted = <T>(entries: Iterable<[string, T]>) =>
			[...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		const isWriter = (uuid: Uuid) => inference.hiddenOpinions.has(uuid);
		const writing = <T>(facts: ReadonlyMap<Uuid, T>): [Uuid, T][] =>
			[...facts].filter(([uuid]) => isWriter(uuid));
		return JSON.stringify([
			// Catalog order is authoring metadata, not an inferred fact: declaring
			// a writer-only property moves it without changing any type.
			sorted(
				inference.caseTypes.map((type) => {
					const { name, parent_type, properties } = type;
					const walk =
						parent_type === undefined
							? undefined
							: ancestorWalk(doc, name, parent_type);
					return [
						name,
						[
							parent_type ?? null,
							walk?.kind === "one" ? walk.identifier : null,
							// The effective catalog already sorts and deduplicates named
							// links. Expand its compact parent with the default child kind.
							declaredCaseRelations(type).map(
								({ identifier, targetType, relationship }) => [
									identifier,
									targetType,
									relationship ?? null,
								],
							),
							sorted(
								properties.map((property) => [
									property.name,
									property.data_type ?? null,
								]),
							),
						],
					];
				}),
			),
			// A Hidden Value that writes no property is read only inside its own
			// form, which a commit editing it already re-validates; only a
			// writer's facts reach other forms and modules.
			sorted(writing(inference.hiddenTypes)),
			sorted(writing(inference.hiddenHeld)),
			[...inference.clockLost].filter(isWriter).sort(),
			sorted(inference.writerOpinions).map(([caseType, byProperty]) => [
				caseType,
				sorted(byProperty).map(([property, types]) => [
					property,
					[...types].sort(),
				]),
			]),
		]);
	},
);

/** A single clock question can write many Basic calendar days. The
 * eligibility of each write and the starting answers belong to the form. */
const basicDaySources = partAnswer("basic day sources", (form: Form) => {
	const opening = new Set(form.openingAssignments?.map(({ field }) => field));
	const byProperty = new Map<
		string,
		{ operation: Uuid; value: Expression }[]
	>();
	for (const operation of form.caseOperations ?? []) {
		if (
			operation.action !== "own" ||
			(operation.placement && operation.placement.kind !== "basic")
		)
			continue;
		for (const write of operation.writes ?? []) {
			if (
				write.via !== undefined ||
				write.condition !== undefined ||
				write.onlyIfChanged === true
			)
				continue;
			const sources = byProperty.get(write.property) ?? [];
			sources.push({ operation: operation.uuid, value: write.value });
			byProperty.set(write.property, sources);
		}
	}
	return { opening, byProperty };
});

export const dayProperties = partAnswer("declared days", (type: CaseType) => {
	const names = new Set<string>();
	for (const property of type.properties)
		if (property.data_type === "date") names.add(property.name);
	return names;
});

/** HQ's untyped basic update leaf wraps the typed source's instant as a day. */
export function directHiddenDayWriter(
	doc: BlueprintDoc,
	writer: Pick<
		HiddenOpinion,
		"field" | "form" | "caseType" | "property" | "holdsCalendarValues"
	>,
	operationUuid?: Uuid,
): boolean {
	const field = doc.fields[writer.field];
	if (
		!keepsHiddenClock(field) ||
		!writer.holdsCalendarValues ||
		RESERVED_CASE_OPERATION_TYPES.has(writer.caseType) ||
		isStandardCaseListProperty(writer.property) ||
		isWritableStandardCaseProperty(writer.property) ||
		["category", "hq_user_id", "state"].includes(writer.property)
	)
		return false;
	const type = caseTypeIn(doc.caseTypes, writer.caseType);
	if (!type || !dayProperties(type).has(writer.property)) return false;
	const form = writer.form === undefined ? undefined : doc.forms[writer.form];
	if (form?.type !== "followup") return false;
	const { opening, byProperty } = basicDaySources(form);
	if (opening.has(writer.field)) return false;
	return (byProperty.get(writer.property) ?? []).some(
		({ operation, value }) =>
			(operationUuid === undefined || operation === operationUuid) &&
			writerOfValue(doc, value)?.uuid === writer.field,
	);
}

/**
 * Each Hidden Value writer that disagrees with the property it writes, with
 * the outputs that disagree. Where the property's type is one every result
 * must fit (`FITTED_PROPERTY_TYPES`), each result that does not is a
 * finding; for any other type the whole value is judged, as a case
 * operation's write of it is (`ruleSets.ts::isWriteAssignable`), so a date
 * saved to a text property is refused either way. A property no fact types
 * holds no finding except a Hidden-only disagreement that names a type a
 * question casts.
 */
export function hiddenWriterVerdicts(
	doc: BlueprintDoc,
): readonly HiddenWriterVerdict[] {
	const inference = inferExpressionTypes(doc);
	return judgeWriters(doc, inference, inference.hiddenOpinions.values());
}

/** An opening-day candidate changes one writer. Only that writer's
 * findings decide whether its original mark is required. */
export function hiddenWriterVerdict(
	doc: BlueprintDoc,
	field: Uuid,
): HiddenWriterVerdict | undefined {
	const inference = inferExpressionTypes(doc);
	const writer = inference.hiddenOpinions.get(field);
	return writer && judgeWriters(doc, inference, [writer])[0];
}

function judgeWriters(
	doc: BlueprintDoc,
	inference: ExpressionInference,
	writers: Iterable<HiddenOpinion>,
): readonly HiddenWriterVerdict[] {
	const verdicts: HiddenWriterVerdict[] = [];
	for (const writer of writers) {
		const agreement = inference.propertyTypes
			.get(writer.caseType)
			?.get(writer.property) ?? { type: undefined, origin: undefined };
		// A direct Hidden Value can already save a full opening instant.
		// The formatted write must keep its clock. A bare HQ day reads as
		// date(field) and a calendar calculation still takes the day slot.
		const opening =
			writer.property === CASE_OPENED_DAY_PROPERTY &&
			agreement.type === "datetime";
		const heldType = inference.hiddenTypes.get(writer.field);
		const lostInstant =
			opening &&
			inference.clockLost.has(writer.field) &&
			(heldType === "datetime" || heldType === undefined);
		const property =
			opening && writer.opinion !== "datetime" && !lostInstant
				? { ...agreement, type: "date" as const }
				: agreement;
		const findings: HiddenWriterFinding[] = [];
		if (property.type !== undefined) {
			const fitted = FITTED_PROPERTY_TYPES.has(property.type);
			const writesDay =
				property.type === "date" && directHiddenDayWriter(doc, writer);
			const whole = writer.wholeType;
			if (
				!fitted &&
				whole !== undefined &&
				!isWriteAssignable(whole, property.type, false)
			)
				findings.push({ reason: "type", path: [], type: whole });
			for (const output of writer.outputs) {
				if (
					fitted &&
					output.type !== undefined &&
					!(writer.textBesideNumber && output.type === "text") &&
					!(writesDay && output.type === "datetime") &&
					!isWriteAssignable(output.type, property.type, output.isoDateText)
				)
					findings.push({
						reason: "type",
						path: output.path,
						type: output.type,
					});
				else if (output.clockLost && property.type === "datetime")
					findings.push({
						reason: "clock-lost",
						path: output.path,
						...(output.type === undefined ? {} : { type: output.type }),
					});
			}
		} else if (
			property.writersDisagree !== true &&
			// A disagreement among text and choices leaves the property
			// untyped, which every one of those values is read back as; one
			// that names a type a question casts can stop a form.
			[...(hiddenOnlyDisagreement(inference, writer) ?? [])].some((type) =>
				CASTING_PROPERTY_TYPES.has(type),
			)
		) {
			for (const output of writer.outputs)
				if (output.type !== undefined)
					findings.push({
						reason: "hidden-disagreement",
						path: output.path,
						type: output.type,
					});
		}
		if (findings.length > 0) verdicts.push({ writer, property, findings });
	}
	return verdicts;
}

/** Only needed for untyped properties. A chain of submitted truth digits
 * can leave every property untyped, so collect the opinions in one pass. */
const hiddenTypesByProperty = answerOver(
	"hidden opinions by property",
	(inference: ExpressionInference) => {
		const result = new Map<string, Map<string, Set<CasePropertyDataType>>>();
		for (const writer of inference.hiddenOpinions.values()) {
			if (writer.opinion === undefined) continue;
			const byName =
				result.get(writer.caseType) ??
				new Map<string, Set<CasePropertyDataType>>();
			const opinions =
				byName.get(writer.property) ?? new Set<CasePropertyDataType>();
			opinions.add(writer.opinion);
			byName.set(writer.property, opinions);
			result.set(writer.caseType, byName);
		}
		return result;
	},
);

/** The types a Hidden-only disagreement names, where there is one: the
 * writer's own results where they disagree, else every opinion of the
 * property's Hidden Value writers. */
function hiddenOnlyDisagreement(
	inference: ExpressionInference,
	writer: HiddenOpinion,
): ReadonlySet<CasePropertyDataType> | undefined {
	if (!writer.outputs.some((output) => output.type !== undefined))
		return undefined;
	if (writer.outputsDisagree)
		return new Set(
			writer.outputs.flatMap((output) =>
				output.type === undefined ? [] : [output.type],
			),
		);
	const opinions = hiddenTypesByProperty(inference)
		.get(writer.caseType)
		?.get(writer.property);
	return opinions &&
		opinions.size > 1 &&
		agreedStorageType(opinions) === undefined
		? opinions
		: undefined;
}

/**
 * The property types every result of a Hidden Value that saves there must
 * fit. A follow-up question that fills itself from a date, time, number or
 * location property casts the saved text through its own answer class, and
 * text that class can't read stops the form (`CASTING_PROPERTY_TYPES`). A
 * list of choices is kept by Nova's case store as a list
 * (`lib/case-store/postgres/submissionEnvelope.ts::
 * storageValueFromEvaluation`), which holds no other text. Text and a single
 * choice take whatever text one result gives, so a branch of another kind
 * stops nothing there: such a property judges the Hidden Value by its whole
 * value instead, as an operation's write is judged.
 */
export const FITTED_PROPERTY_TYPES: ReadonlySet<CasePropertyDataType> = new Set(
	[...CASTING_PROPERTY_TYPES, "multi_select"],
);

function concreteType(
	type: NodeType | undefined,
): CasePropertyDataType | undefined {
	const data = scalarDataType(type?.data);
	return data === undefined || data === ANY_TYPE || data === "boolean"
		? undefined
		: data;
}

function castTextOf(value: Expression): SubmittedOutput["castText"] {
	if (isInstantText(value)) return "datetime";
	if (value.kind !== "term" || value.term.kind !== "literal") return;
	const text = value.term.value;
	// DateUtils checks days in the month. Its setvalue parser also
	// requires a capital T between date and time and a capital Z for UTC.
	if (typeof text !== "string" || literalInstantMicros(text) === undefined)
		return;
	if (text.length === 10) return "date";
	if (text[10] === "T" && !text.endsWith("z")) return "datetime";
}

type CastInput = Pick<
	SubmittedOutput,
	"type" | "held" | "isoDateText" | "castText"
>;

/** SetValueAction casts wrapData's uncast value. A native Date is wrapped
 * as the receiving class first. DateData accepts only a day string, while
 * DateTimeData also parses a day without a clock. A wall time is neither. */
function unprovenDateCast(
	cast: "date" | "datetime" | undefined,
	source: CastInput,
) {
	if (!cast || source.held === "date" || source.type === "date") return false;
	if (
		source.type === "text" &&
		(source.isoDateText || source.castText === "date")
	)
		return false;
	return (
		cast === "date" ||
		(source.type !== "datetime" &&
			!(source.type === "text" && source.castText === "datetime"))
	);
}

/** The value reaching a case writer after a hidden assignment. Starting
 * answers cast into their declared type. Calculations keep the expression's
 * own class, except for the numeric and boolean coercions in wrapData. */
function hiddenAssignmentType(
	site: AnswerSite,
	node: NodeType | undefined,
	forStorage: boolean,
): CasePropertyDataType | undefined {
	const bind = answerBind(site);
	const value = concreteType(node);
	if (bind === undefined) return value;
	if (bind === "boolean") return undefined;
	if (site.source === "default_value") {
		// An untyped starting answer is cast to nothing: Core holds it as
		// UncastData (`AnswerDataFactory.templateByDataType`, DATATYPE_NULL),
		// the same text the automatic `xsd:string` holds as StringData, so
		// it keeps the value's own type as the automatic one does.
		if (bind === "untyped") return value;
		if (bind === "long") return forStorage ? "text" : "decimal";
		if (bind === "file" || bind === "barcode") return "text";
		return bind;
	}
	return calculatedAssignmentType(bind, value, scalarHeldOf(node), forStorage);
}

type StorageOutput = Pick<
	SubmittedOutput,
	"type" | "blank" | "isoDateText" | "truthDigit"
>;

/** BooleanData serializes to a digit without choosing numeric storage.
 * A real number, or any other typed writer, still needs the digit to fit. */
function onlyTruthDigits(outputs: readonly StorageOutput[]): boolean {
	return (
		outputs.some((output) => output.truthDigit) &&
		outputs.every((output) => output.truthDigit || output.type === undefined)
	);
}

/** A writer contributes its agreed storage type, or all its concrete types
 * when there is no agreement. Unknown and empty results contribute none. */
function storageOpinion(outputs: readonly StorageOutput[]) {
	const types = new Set<CasePropertyDataType>();
	for (const { type } of outputs) if (type !== undefined) types.add(type);
	const opinion = agreedStorageType(types);
	return {
		opinion,
		types: opinion === undefined ? [...types] : [opinion],
		outputsDisagree: types.size > 0 && opinion === undefined,
	};
}

/** Whether an expression is the blank text literal `''`, with no declared
 * type: the one starting value an attachment question keeps. */
export function isBlankLiteral(expression: Expression): boolean {
	return (
		expression.kind === "term" &&
		expression.term.kind === "literal" &&
		expression.term.value === "" &&
		expression.term.data_type === undefined
	);
}

/** The scalar class a held value unpacks to. */
function scalarHeldOf(type: NodeType | undefined): ScalarHeld | undefined {
	const held = type?.held;
	if (held === undefined || held === "sequence") return undefined;
	return typeof held === "object" ? held.nodes : held;
}

interface FieldWriter {
	readonly field: Field;
	readonly caseType: string;
	readonly property: string;
	readonly projectedType?: "date" | "text";
	readonly textBesideNumber?: true;
}
type HiddenDestination = Pick<
	FieldWriter,
	"caseType" | "property" | "textBesideNumber"
>;
interface AnswerSite {
	readonly field:
		| HiddenField
		| Extract<
				Field,
				{ kind: "date" | "datetime" | "text" | "secret" | "barcode" }
		  >;
	readonly form: Uuid | undefined;
	readonly source: HiddenValueSource | undefined;
	readonly expression: Expression | undefined;
	/** The first case write whose whole value reads it (`writerOfValue`). */
	readonly write: HiddenDestination | undefined;
}
interface HiddenWriterSite extends AnswerSite {
	readonly field: HiddenField;
}

function answerBind({ field }: AnswerSite): HiddenField["answerType"] {
	if (field.kind === "hidden") return field.answerType;
	// These visible answers are consulted only before worker input.
	// StringData and UncastData both pass the received spelling through.
	return field.kind === "date" || field.kind === "datetime"
		? field.kind
		: "untyped";
}

interface OperationWrite {
	readonly form: Uuid;
	readonly operation: Uuid;
	readonly caseType: string;
	readonly property: string;
	readonly value: Expression;
	readonly currentCaseType: string | undefined;
	readonly operationIds: ReadonlySet<Uuid>;
	readonly textBesideNumber?: true;
}
/** Setvalues run in order within one form opening or one inserted row. */
interface OpeningPosition {
	readonly scope: Uuid;
	readonly at: number;
	/** Without a trigger the calculation first runs after all setvalues. */
	readonly firstTrigger?: number;
	readonly unresolvedTrigger?: true;
	readonly until?: number;
	readonly survivesInsert?: true;
}

export function repeatCountRead(term: Term): Uuid | undefined {
	return term.kind === "form-node" &&
		term.node.kind === "repeat" &&
		term.node.role === "count-result"
		? term.node.repeat
		: undefined;
}

/** Assignment order and triggers depend only on this form's field tree. */
export const openingPositions = answerOver(
	"opening assignment positions",
	deriveOpeningPositions,
);

/** Timing depends on every field a calculation reads, including a visible
 * answer in an if condition. Its result branches alone cannot tell us
 * which setvalues trigger it (Core XPathConditional and FormDef). */
function deriveOpeningPositions(slice: FormSlice) {
	const { formUuid: form, order, fields, tree } = slice;
	const positions = new Map<Uuid, OpeningPosition>();
	const defaults = new Map<Uuid, number>();
	const calculations = new Map<Uuid, Expression>();
	visitHeldFields(form, fields, order, tree, (child, parent, field) => {
		if (positions.has(child)) return false;
		const scope =
			fields[parent]?.kind === "repeat"
				? parent
				: (positions.get(parent)?.scope ?? form);
		const at = positions.size;
		positions.set(child, { at, scope });
		if ("default_value" in field && isExpression(field.default_value))
			defaults.set(child, at);
		if (field.kind === "hidden" && isExpression(field.calculate))
			calculations.set(child, field.calculate);
		// A read of the count always materializes its calculated carrier
		// beside the repeat. Its trigger index uses the repeat's identity.
		if (
			field.kind === "repeat" &&
			field.repeat_mode === "count_bound" &&
			isExpression(field.repeat_count)
		)
			calculations.set(child, field.repeat_count);
		return true;
	});
	if (!defaults.size) return positions;
	// Index only dependencies within this opening event. An enclosing
	// form or row has already settled.
	const readers = new Map<Uuid, Set<Uuid>>();
	const reads = new Map<Uuid, Set<Uuid>>();
	const rooted = new Set<Uuid>();
	const unresolved = new Set<Uuid>();
	for (const [target, calculation] of calculations) {
		const scope = positions.get(target)?.scope;
		const inputs = new Set<Uuid>();
		let direct = false;
		walkExpressionTerms(calculation, (term) => {
			let source: Uuid;
			if (term.kind === "field" && term.role === undefined) {
				source = term.uuid;
				if (source === scope) rooted.add(target);
				// Reading a repeated row does not read its generated count.
				if (fields[source]?.kind === "repeat") return;
			} else {
				const count = repeatCountRead(term);
				if (!count || !calculations.has(count)) {
					if (
						term.kind === "form-node" ||
						term.kind === "repeat-row" ||
						term.kind === "field"
					)
						unresolved.add(target);
					return;
				}
				source = count;
			}
			if (positions.get(source)?.scope !== scope) return;
			if (defaults.has(source)) direct = true;
			inputs.add(source);
			const affected = readers.get(source) ?? new Set<Uuid>();
			affected.add(target);
			readers.set(source, affected);
		});
		reads.set(target, inputs);
		// Even a blank jr-insert assignment fires its direct readers.
		// Core skips them in the final rooted pass unless reached again.
		if (!direct || scope === form) rooted.add(target);
	}
	for (const source of rooted)
		for (const target of readers.get(source) ?? []) rooted.add(target);
	// Other generated inputs can have their own actions. Preserve possible
	// results without claiming that they replace a known starting answer.
	for (const source of unresolved) {
		const start = positions.get(source);
		if (start) positions.set(source, { ...start, unresolvedTrigger: true });
		for (const target of readers.get(source) ?? []) unresolved.add(target);
	}

	// Process setvalues in order (or reverse order). The first visit to
	// a calculation fixes its boundary and traverses its readers once.
	function triggers(ordered: readonly [Uuid, number][]) {
		const times = new Map<Uuid, number>();
		for (const [field, at] of ordered) {
			const pending = [field];
			for (const source of pending) {
				for (const target of readers.get(source) ?? []) {
					if (times.has(target)) continue;
					times.set(target, at);
					pending.push(target);
				}
			}
		}
		return times;
	}
	const orderedDefaults = [...defaults];
	const first = triggers(orderedDefaults);
	const last = triggers(orderedDefaults.reverse());
	const following = nextOpeningTriggers(defaults, first, last, reads);
	for (const [target, firstTrigger] of first) {
		const start = positions.get(target);
		if (!start) continue;
		if (!defaults.has(target)) {
			positions.set(target, { ...start, firstTrigger });
			continue;
		}
		const until = following.get(target);
		positions.set(target, {
			...start,
			firstTrigger,
			until,
			...(!rooted.has(target) &&
				until === undefined && { survivesInsert: true as const }),
		});
	}
	return positions;
}

/** The answers and temporary values seen during form opening. */
interface HiddenAnalysis {
	/** A worker can replace this question's starting answer. */
	readonly visible?: true;
	readonly bind?: HiddenField["answerType"];
	readonly source?: HiddenValueSource;
	/** A starting answer seen by a later setvalue or retained on insert. */
	readonly opening?: HiddenAnalysis;
	readonly position?: OpeningPosition;
	readonly startingHeld?: ScalarHeld;
	/** Only the Project pass verifies the source of a temporal setvalue. */
	readonly startingCast?: "date" | "datetime";
	readonly invalidDefaults?: readonly CheckPath[];
	readonly invalidLoads?: readonly Uuid[];
	readonly expressionType: CasePropertyDataType | undefined;
	readonly whole: NodeType | undefined;
	readonly outputs: readonly (HiddenWriterOutput & {
		readonly node: NodeType | undefined;
		readonly copy?: Uuid;
		readonly held: ScalarHeld | undefined;
		readonly castText?: SubmittedOutput["castText"];
		readonly truthDigit?: true;
	})[];
	readonly opinion: CasePropertyDataType | undefined;
	readonly outputsDisagree: boolean;
}

/** A direct copy can hide several concrete results behind one unknown or
 * widened field type. Carry each distinct settled result over each copy
 * once, and each starting result only as its earliest event moves back.
 * This bounds diamonds and cycles without following the stack.
 * Keep each local path so a field finding names the branch the author sees. */
function submittedOutputs(
	analyses: ReadonlyMap<Uuid, HiddenAnalysis>,
	invalidStartingCasts?: Map<string, Uuid>,
	before?: ReadonlyMap<Uuid, HiddenAnalysis>,
): SubmittedOutputs {
	// A start and a calculation of the same field are distinct nodes.
	// A start that survives row initialization can also reach a case write.
	type Source = Uuid | HiddenAnalysis;
	const nodes = new Map<Source, HiddenAnalysis>(analyses);
	const openingFields = new Map<HiddenAnalysis, Uuid>();
	for (const [field, { opening }] of analyses) {
		if (!opening) continue;
		nodes.set(opening, opening);
		openingFields.set(opening, field);
	}
	// Core casts each setvalue when it runs. An intervening calculation
	// or case load may replace the answer but cannot undo a failed cast.
	function failedCast(field: Source, ...event: readonly unknown[]) {
		const uuid = typeof field === "string" ? field : openingFields.get(field);
		if (uuid !== undefined)
			invalidStartingCasts?.set(JSON.stringify([uuid, ...event]), uuid);
	}
	const results = new Map<Uuid, SubmittedOutput[]>();
	const copies = new Map<
		Source,
		{
			field: Source;
			path: CheckPath;
			clockLost: boolean;
			assigned: CasePropertyDataType | undefined;
		}[]
	>();
	const choices = new Map<Source, "single_select" | "multi_select">();
	// Only a default can capture a temporary value. Trace its copied inputs
	// backwards through calculations in this event. Stop at each default,
	// which starts a new cascade even if the field also has a calculation.
	const captures = [...nodes.values()].flatMap((node) =>
		node.source === "default_value" &&
		node.position &&
		node.outputs.some(({ copy }) => copy)
			? [{ node, position: node.position }]
			: [],
	);
	const readers = new Map<HiddenAnalysis, Set<HiddenAnalysis>>();
	function bounds() {
		const times = new Map<HiddenAnalysis, number>();
		for (const { node, position } of captures) {
			const work = [node];
			for (const reader of work) {
				for (const { copy } of reader.outputs) {
					if (!copy) continue;
					const input = analyses.get(copy);
					if (
						!input ||
						(input.source !== "calculate" && !input.opening) ||
						input.position?.scope !== position.scope
					)
						continue;
					const uses = readers.get(input) ?? new Set<HiddenAnalysis>();
					uses.add(reader);
					readers.set(input, uses);
					if (times.has(input)) continue;
					times.set(input, position.at);
					work.push(input);
				}
			}
		}
		return times;
	}
	captures.sort((a, b) => a.position.at - b.position.at);
	const defaults = new Map(
		captures.map(({ node, position }) => [node, position.at]),
	);
	const firstCapture = bounds();
	captures.reverse();
	const lastCapture = bounds();
	const nextCapture = nearestOpeningTime(
		defaults,
		firstCapture,
		lastCapture,
		readers,
	);
	// A lookup at the other end of an interval must not evict the cached
	// next read for neighbouring assignments at its start.
	const afterExpiry = nearestOpeningTime(
		defaults,
		firstCapture,
		lastCapture,
		readers,
	);
	// A setvalue can be seen by later defaults in its own event, until
	// another assignment replaces the same answer. A dependent calculation
	// is triggered immediately and can itself be overwritten.
	type Assignment = OpeningPosition & {
		readonly temporary: boolean;
	};
	const pending: [Source, SubmittedOutput, Assignment | undefined][] = [];
	const seen = new Map<Source, Map<string, number>>();
	const record = (
		field: Source,
		result: SubmittedOutput,
		event?: Assignment,
	) => {
		const uuid = typeof field === "string" ? field : openingFields.get(field);
		if (
			uuid !== undefined &&
			!event?.temporary &&
			!analyses.get(uuid)?.visible
		) {
			const values = results.get(uuid) ?? [];
			values.push(result);
			results.set(uuid, values);
		}
		if (!copies.has(field)) return;
		let until = event?.until;
		if (event?.temporary) {
			// Both slots have the same readers. Only reads in (at, until]
			// can see this result, even if the scope has many other defaults.
			const input = uuid && analyses.get(uuid);
			if (!input) return;
			const next = nextCapture(input, event.at);
			if (next === undefined || next > (until ?? Infinity)) return;
			// Equal first excluded reads mean equivalent expiries. Keep the
			// real expiry on the event for the ordered checks below.
			if (until !== undefined) until = afterExpiry(input, until);
		}
		const known = seen.get(field) ?? new Map<string, number>();
		const key = JSON.stringify([
			result.type,
			result.blank,
			result.isoDateText,
			result.castText,
			result.previousCast,
			result.clockLost,
			result.held,
			result.truthDigit,
			result.choice,
			event?.temporary === true,
			event?.scope,
			until,
		]);
		// With the same scope and expiry, the earliest occurrence reaches
		// every default a later copy could reach. Cycles add nothing.
		const prior = known.get(key);
		if (prior !== undefined && prior <= (event?.at ?? -1)) return;
		known.set(key, event?.at ?? -1);
		seen.set(field, known);
		pending.push([field, result, event]);
	};
	const add = (
		field: Source,
		result: SubmittedOutput,
		trigger?: Assignment,
	) => {
		const node = nodes.get(field);
		const position = node?.position;
		if (node?.source === "default_value" && position) {
			// A setvalue starts a new cascade even if it captures a
			// temporary result from an earlier assignment.
			record(field, result, {
				...position,
				temporary: typeof field !== "string" && !position.survivesInsert,
			});
			return;
		}
		if (typeof field !== "string") return;
		if (
			!position ||
			node?.source !== "calculate" ||
			position.unresolvedTrigger
		) {
			record(field, result, trigger);
			return;
		}
		// A direct copy follows the event that supplied this particular
		// answer. Other results are available from the first trigger, or
		// only after ready actions finish if the calculation never fired.
		const event: Assignment = trigger ?? {
			scope: position.scope,
			at: position.firstTrigger ?? Infinity,
			temporary: false,
		};
		if (
			node.opening &&
			event.at < position.at &&
			position.at < (event.until ?? Infinity)
		) {
			// The field's own setvalue interrupts the calculation until
			// the next trigger. A temporary input may expire in the gap.
			record(field, result, { ...event, temporary: true, until: position.at });
			const at = position.until ?? Infinity;
			if (!event.temporary || at < (event.until ?? Infinity))
				record(field, result, { ...event, at });
			return;
		}
		record(field, result, event);
	};
	for (const [field, analysis] of nodes) {
		if (invalidStartingCasts) {
			for (const load of analysis.invalidLoads ?? [])
				failedCast(field, "load", load);
			for (const path of analysis.invalidDefaults ?? [])
				failedCast(field, "start", path);
		}
		for (const { copy, path, clockLost, type } of analysis.outputs) {
			if (copy === undefined) {
				// Only an independently typed choice can supply a list
				// answer. A type borrowed from a case destination cannot.
				if (
					(type === "single_select" || type === "multi_select") &&
					analysis.expressionType === type &&
					analysis.opinion === type
				)
					choices.set(field, type);
				continue;
			}
			const opening = analyses.get(copy)?.opening;
			for (const source of opening ? [copy, opening] : [copy]) {
				const uses = copies.get(source) ?? [];
				uses.push({ field, path, clockLost, assigned: type });
				copies.set(source, uses);
			}
		}
	}
	// A copy can be the choice branch of a later calculation. Visit
	// each independently typed answer once, including newly added ones.
	for (const [source, type] of choices) {
		if (typeof source !== "string") continue;
		for (const { field } of copies.get(source) ?? []) {
			const target = nodes.get(field);
			if (target?.expressionType === type && target.opinion === type)
				choices.set(field, type);
		}
	}
	for (const [field, analysis] of nodes) {
		const prior =
			before &&
			(typeof field === "string"
				? before.get(field)
				: before.get(openingFields.get(field) as Uuid)?.opening);
		let index = -1;
		for (const { node: _node, copy, ...output } of analysis.outputs) {
			index++;
			if (copy !== undefined) continue;
			const previous = prior?.outputs[index];
			// Compare the same branch on the unchanged document. Separate
			// only results whose earlier class a copy could distinguish.
			const previousCast: CastInput | undefined =
				previous &&
				(previous.type !== output.type ||
					previous.held !== output.held ||
					previous.isoDateText !== output.isoDateText ||
					previous.castText !== output.castText)
					? {
							type: previous.type,
							held: previous.held,
							isoDateText: previous.isoDateText,
							castText: previous.castText,
						}
					: undefined;
			// Recalculate.wrapData keeps BooleanData even on a string bind.
			// XFormAnswerDataSerializer submits it as one integer digit.
			add(
				field,
				!output.blank && output.held === "boolean"
					? { ...output, type: "int", isoDateText: false, truthDigit: true }
					: previousCast
						? { ...output, previousCast }
						: output,
			);
		}
	}
	let cursor = 0;
	function propagate() {
		while (cursor < pending.length) {
			const [source, result, event] = pending[cursor++];
			for (const { field, path, clockLost, assigned } of copies.get(source) ??
				[]) {
				const target = nodes.get(field);
				const bind = target?.bind;
				const starting = target?.source === "default_value";
				// A row inserted after the parent event reads the parent's
				// settled answers. Its local field order starts afresh.
				const sameScope = event?.scope === target?.position?.scope;
				if (event?.temporary && !sameScope) continue;
				const active = sameScope ? event : undefined;
				if (
					starting &&
					active &&
					target.position &&
					target.position.at > (active.until ?? Infinity)
				)
					continue;
				if (
					starting &&
					active &&
					target.position &&
					target.position.at <= active.at
				) {
					// An answer first assigned later is still blank here.
					// A dual-slot field may already hold its own default.
					// A case load runs later than that default.
					const origin = nodes.get(source);
					if (
						!active.temporary &&
						!(
							origin?.opening?.position &&
							origin.opening.position.at < target.position.at
						)
					)
						add(field, {
							path,
							type: undefined,
							held: target.startingHeld,
							blank: true,
							isoDateText: false,
							clockLost: false,
						});
					continue;
				}
				const transparent =
					bind === undefined ||
					bind === "untyped" ||
					(!starting && bind === "text");
				// A copied field's read type can be borrowed from its own
				// destination. Test each actual result at the receiving bind.
				const unproven =
					target?.startingCast &&
					!result.blank &&
					unprovenDateCast(target.startingCast, result);
				// A copied value's representative source branch can change
				// as equal outputs join. Only the receiving branch identifies
				// this assignment. Track a changed input independently.
				if (unproven && invalidStartingCasts)
					failedCast(
						field,
						result.previousCast &&
							!unprovenDateCast(target.startingCast, result.previousCast)
							? "changed-start"
							: "start",
						path,
						typeof source === "string" ? source : openingFields.get(source),
						typeof source === "string" ? nodes.get(source)?.source : "opening",
					);
				// Recalculate.wrapData returns null for an empty read before
				// SetValueAction can cast it through any declared bind.
				const assignedType = result.blank
					? undefined
					: bind === "boolean"
						? "int"
						: starting
							? transparent
								? result.type
								: assigned
							: calculatedAssignmentType(bind, result.type, result.held, true);
				const type = unproven ? "text" : assignedType;
				// A calculation wraps the input's class even on a typed
				// question. A starting answer casts through the bind.
				const previous = result.previousCast;
				const previousCast =
					!previous || bind === "boolean" || (starting && !transparent)
						? undefined
						: starting
							? { ...previous, held: target.startingHeld }
							: {
									...previous,
									type: calculatedAssignmentType(
										bind,
										previous.type,
										previous.held,
										true,
									),
									held: calculatedHeld(bind, previous.held),
								};
				add(
					field,
					{
						...result,
						path,
						...(previous && { previousCast }),
						// Any further copy reads the new answer, not the
						// literal spelling that supplied this cast.
						...(target?.startingCast &&
							result.castText && {
								castText: undefined,
							}),
						// Both BooleanData and its uncast digit in StringData
						// survive a numeric calculation bind. A choice cast changes it.
						truthDigit:
							type !== "int"
								? undefined
								: bind === "boolean"
									? true
									: starting && !transparent
										? undefined
										: result.truthDigit,
						choice:
							transparent &&
							!result.blank &&
							result.type !== undefined &&
							!result.truthDigit
								? ((assigned === undefined ? choices.get(field) : undefined) ??
									result.choice)
								: undefined,
						// SetValueAction casts through the receiving bind, including
						// an automatic date and time selected by a case write.
						held: unproven
							? "string"
							: starting
								? target.startingHeld
								: calculatedHeld(bind, result.held),
						type,
						clockLost: result.clockLost || clockLost,
					},
					active,
				);
			}
		}
	}
	propagate();
	// A chain ending in a copy cycle with no result supplies no evidence.
	// Keep that branch present even when another branch supplies a day.
	for (const source of copies.keys()) {
		if (
			typeof source === "string" && !analyses.get(source)?.visible
				? results.has(source)
				: seen.has(source)
		)
			continue;
		add(source, {
			path: [],
			type: undefined,
			held: undefined,
			blank: false,
			isoDateText: false,
			clockLost: false,
		});
	}
	propagate();
	// The ISO exception is evidence about the text the field submits. An
	// unresolved nonblank branch prevents a partial list from certifying
	// that text as a day. A genuine unknown keeps its lack of an opinion.
	for (const values of results.values()) {
		if (!values.some(({ type, blank }) => type === undefined && !blank))
			continue;
		for (const [index, value] of values.entries())
			if (value.isoDateText) values[index] = { ...value, isoDateText: false };
	}
	return results;
}

function holdsCalendarValues(analysis: HiddenAnalysis): boolean {
	return analysis.outputs.every(
		({ blank, node }) => blank || scalarHeldOf(node) === "date",
	);
}

interface TypingState {
	readonly hidden: ReadonlyMap<Uuid, CasePropertyDataType | undefined>;
	readonly properties: ReadonlyMap<string, PropertyAgreement>;
	readonly operations: readonly (CasePropertyDataType | undefined)[];
}

const propertyKey = (caseType: string, property: string): string =>
	`${caseType}\u0000${property}`;

/** Preserve the operation reader's reverse order, including its stop at
 * a missing field. Inference can change the Hidden Values in each pass.
 * The rest of this inventory belongs to the slice. */
const operationFields = answerOver(
	"operation field inventory",
	(slice: FormSlice) => {
		const hidden: Uuid[] = [];
		const types = new Map<Uuid, CasePropertyDataType | "_any">();
		const stack = [...(slice.order[slice.formUuid] ?? [])];
		const seen = new Set<Uuid>();
		while (stack.length) {
			const uuid = stack.pop();
			if (uuid === undefined) break;
			if (seen.has(uuid)) continue;
			seen.add(uuid);
			const field = slice.fields[uuid];
			if (!field) continue;
			if (field.kind === "hidden") {
				hidden.push(uuid);
				types.set(uuid, ANY_TYPE);
			} else {
				const dataType = caseDataTypeForFieldKind(field.kind);
				if (dataType !== undefined) types.set(uuid, dataType);
			}
			stack.push(...(slice.order[uuid] ?? []));
		}
		return { types, hidden };
	},
);

const operationFieldTypes = answerOverBy(
	"operation field types",
	(hidden: readonly (CasePropertyDataType | undefined)[]) => hidden,
	(
		inventory: ReturnType<typeof operationFields>,
		hidden: readonly (CasePropertyDataType | undefined)[],
	) => {
		if (hidden.length === 0) return inventory.types;
		const result = new Map(inventory.types);
		for (const [index, uuid] of inventory.hidden.entries())
			result.set(uuid, hidden[index] ?? ANY_TYPE);
		return result;
	},
);

interface ResolvedWrite {
	readonly property: string;
	readonly value: Expression;
	readonly caseType: string;
	readonly via?: CaseWriteKey["via"];
	readonly name: boolean;
	readonly untypedAnswer?: true;
	readonly textBesideNumber?: true;
}

interface EntryWrites {
	readonly form: Uuid;
	readonly entry: Uuid;
	readonly currentCaseType: string | undefined;
	readonly operations: {
		readonly operation: CaseOperation;
		readonly writes: readonly ResolvedWrite[];
	}[];
}

/** Destinations depend on the document alone. A dependency walk can ask
 * for them before inference, and every column snapshot uses the same ones. */
const resolvedCaseWrites = documentAnswer(
	"resolved case writes",
	(doc: BlueprintDoc) => {
		const declared = caseTypesWithRelations(doc);
		const declaredTypes = Object.values(doc.modules).some(
			(menu) => menu.caseType === USERCASE_CASE_TYPE,
		)
			? [
					...declared.filter((type) => type.name !== USERCASE_CASE_TYPE),
					usercaseCaseType(doc),
				]
			: declared;
		const entries: EntryWrites[] = [];
		// Process ordinary content first so a replacement writer cannot change the
		// question's bind on the one XForm all of its entries share.
		const forms = Object.values(doc.forms);
		const owningModule = firstModulesListingForms(doc.formOrder);
		for (const entry of [
			...forms.filter((form) => !form.shadowOf),
			...forms.filter((form) => form.shadowOf),
		]) {
			const form = entry.shadowOf ? doc.forms[entry.shadowOf.form] : entry;
			if (!form || form.shadowOf) continue;
			const formUuid = form.uuid;
			const moduleUuid = owningModule(formUuid) as Uuid | undefined;
			const currentCaseType =
				moduleUuid === undefined
					? undefined
					: doc.modules[moduleUuid]?.caseType;
			const operations: EntryWrites["operations"] = [];
			entries.push({
				form: formUuid,
				entry: entry.uuid,
				currentCaseType,
				operations,
			});
			for (const operation of orderedCaseOperations(form)) {
				// The form's own change has no stored case type: it changes the
				// case of the form's module.
				const originalType = operation.caseType ?? currentCaseType;
				const startingType = entry.shadowOf
					? entryOperationCaseType(doc, entry.uuid, operation)
					: originalType;
				const operationType = operation.retype ?? startingType;
				if (
					entry.shadowOf &&
					operationType === (operation.retype ?? originalType) &&
					(operation.retypeCondition === undefined ||
						startingType === originalType)
				) {
					if (operation.action === "create")
						operations.push({ operation, writes: [] });
					continue;
				}
				if (operationType === undefined) continue;
				const calculatedType =
					(operation.action === "create" &&
						operation.typeExpression !== undefined) ||
					operation.retypeExpression !== undefined;
				const directTypes = possibleCaseOperationWriteTypes(
					operation,
					startingType,
				);
				const several =
					directTypes && directTypes.size > 1
						? severalTypesOfBlockWrites(operation, startingType)
						: undefined;
				const writes: ResolvedWrite[] = [];
				if ("name" in operation && isExpression(operation.name))
					writes.push({
						property: "case_name",
						value: operation.name,
						caseType: operationType,
						name: true,
					});
				for (const write of operation.writes ?? []) {
					if (write.property.length === 0 || write.fromLinkedRecord) continue;
					// These update leaves neither declare a property nor change
					// the type of the case metadata a later form reads. A Hidden
					// Value can still type another property it writes.
					if (isSavedCaseMetadataWrite(write)) continue;
					// A write through `via` lands on the case above, as a `prop`
					// read's ancestor arm resolves it; an unresolved one has no
					// destination to type.
					const destination =
						write.via === undefined
							? { ok: true as const, caseType: operationType }
							: resolveRelationDestination(
									{ kind: "ancestor", via: write.via },
									operationType,
									declared,
								);
					if (!destination.ok) continue;
					// The owner of a case above is its owner, as the operation's
					// own owner facet is, never a property of its type; its name
					// is the name the case's type holds as text.
					if (write.via !== undefined && write.property === "owner_id")
						continue;
					const types =
						write.via === undefined
							? (directTypes ?? [])
							: [destination.caseType];
					const held =
						write.via === undefined &&
						declaredTextBesideNumber(doc.caseTypes, several, write.property);
					for (const caseType of types) {
						if (
							caseType === "" ||
							(calculatedType && !caseTypeIn(declaredTypes, caseType))
						)
							continue;
						writes.push({
							property: write.property,
							value: write.value,
							caseType,
							...(write.via && { via: write.via }),
							name: write.via !== undefined && write.property === "case_name",
							...(write.untypedAnswer && { untypedAnswer: true }),
							...(held &&
								NUMERIC_DATA_TYPES.has(
									casePropertyIn(declaredTypes, caseType, write.property)
										?.data_type ?? "",
								) && { textBesideNumber: true }),
						});
					}
				}
				if (writes.length || operation.action === "create")
					operations.push({ operation, writes });
			}
		}
		return { declaredTypes, entries };
	},
);

export interface OpeningDayPropertyWriter {
	readonly form: Uuid;
	readonly entry: Uuid;
	readonly operation: Uuid;
	readonly caseType: string;
	readonly property: string;
	readonly via?: CaseWriteKey["via"];
	readonly value: Expression;
}

/** Every source that can supply a property's inferred type, including
 * peer writers and replacement entries. Metadata reads have fixed types. */
export const openingDayPropertyWriters = documentAnswer(
	"opening day property writers",
	(doc: BlueprintDoc): readonly OpeningDayPropertyWriter[] => {
		const sources: OpeningDayPropertyWriter[] = [];
		for (const { form, entry, operations } of resolvedCaseWrites(doc).entries) {
			for (const { operation, writes } of operations) {
				for (const { caseType, property, via, value } of writes) {
					if (
						isStandardCaseListProperty(property) ||
						property === CASE_DEVICE_NAME_PROPERTY ||
						property === CASE_LOCATION_PROPERTY
					)
						continue;
					sources.push({
						form,
						entry,
						operation: operation.uuid,
						caseType,
						property,
						...(via && { via }),
						value,
					});
				}
			}
		}
		return sources;
	},
);

class Inference {
	private readonly fieldContext: ReturnType<typeof inferenceFieldContext>;
	private readonly declaredTypes: readonly CaseType[];
	private readonly untyped: ReturnType<typeof untypedExpressionFacts>;
	private readonly fieldWriters: readonly FieldWriter[];
	private readonly hiddenSites: readonly HiddenWriterSite[];
	/** The property each Hidden Value is the typed writer of. */
	private readonly hiddenWrites: ReadonlyMap<Uuid, HiddenDestination>;
	private readonly operationWrites: readonly OperationWrite[];
	/** The held class of each Hidden Value an operation's write reads, as
	 * the last `finish` settled it: an operation's opinion reads a Hidden
	 * Value as the gate does, so a yes or no Hidden Value stands as its
	 * branch's condition. Empty until the first settlement. */
	private operationHeld: ReadonlyMap<Uuid, ScalarHeld> = new Map();
	/** Whether any operation's write reads a Hidden Value, the only reads
	 * the held classes change. */
	private readonly operationsReadHidden: boolean;
	/** Direct copies of a fixed source, ordered from the source outwards. */
	private stableCopies?: ReadonlyMap<Uuid, Uuid>;
	/** Every field whose starting value is a property's value, by the
	 * property's key. */
	private readonly preloadReaders = new Map<string, Set<Field>>();
	/** Loads run after the form's defaults. Each supply can fill a field
	 * once, in supply order, so the last one supplies the settled answer. */
	private readonly openingAssignments = new Map<
		Uuid,
		{
			readonly uuid: Uuid;
			readonly caseType: string | undefined;
			readonly property: string;
		}[]
	>();
	/** Every written property, by key, with its case type and name. */
	private readonly written = new Map<
		string,
		{ readonly caseType: string; readonly property: string }
	>();
	/** Every Hidden Value each Hidden Value's value names: an analysis reads
	 * a Hidden Value's facts only through a reference to its uuid (a slot's
	 * expectation never carries its own field's type), so these are the only
	 * Hidden Value facts it reads. */
	private readonly siteReads: ReadonlyMap<Uuid, readonly Uuid[] | undefined>;
	/** The Hidden Values whose value may read the case catalog: every one
	 * except those built only from answers, literals and pure operations. */
	private readonly readsCatalog: ReadonlySet<Uuid>;
	/** Visible Text read by a default or a calculation in the same scope. */
	private readonly textStarts = new Map<Uuid, AnswerSite>();
	private readonly startingOrder = new Map<
		Uuid,
		ReadonlyMap<Uuid, OpeningPosition>
	>();
	/** The analyses of the latest pass, each with the facts it read, so a
	 * pass analyses again only a Hidden Value whose facts moved. */
	private readonly passAnalyses = new Map<
		Uuid,
		{
			readonly key: string;
			readonly catalogKey: string;
			readonly analysis: HiddenAnalysis;
		}
	>();

	constructor(
		private readonly doc: BlueprintDoc,
		private readonly tables?: LookupTypeIndex,
	) {
		this.fieldContext = inferenceFieldContext(doc, tables);
		const { declaredTypes, entries } = resolvedCaseWrites(doc);
		this.declaredTypes = declaredTypes;
		this.untyped = untypedExpressionFacts(doc);
		const fieldWriters: FieldWriter[] = [];
		const hiddenWrites = new Map<Uuid, HiddenDestination>();
		const operationWrites: OperationWrite[] = [];
		for (const { form: formUuid, currentCaseType, operations } of entries) {
			const operationIds = new Set<Uuid>();
			for (const { operation, writes } of operations) {
				let previousCreates: ReadonlySet<Uuid> | undefined;
				for (const write of writes) {
					const key = propertyKey(write.caseType, write.property);
					const target = {
						caseType: write.caseType,
						property: write.property,
						...(write.textBesideNumber && { textBesideNumber: true as const }),
					};
					const day = caseWriteCalendarDayRead(doc, write.value);
					const field = writerOfValue(doc, day ?? write.value);
					// A question's whole value saved as is: its kind types the
					// property. A Hidden Value is the typed writer of the first
					// property it saves to.
					if (
						field !== undefined &&
						(write.untypedAnswer ||
							day !== undefined ||
							field.kind !== "hidden" ||
							!hiddenWrites.has(field.uuid))
					) {
						if (
							field.kind === "hidden" &&
							day === undefined &&
							!write.untypedAnswer
						)
							hiddenWrites.set(field.uuid, target);
						fieldWriters.push({
							field,
							...target,
							...(write.untypedAnswer && { projectedType: "text" as const }),
							...(day !== undefined && {
								projectedType: isWritableStandardCaseProperty(write.property)
									? "text"
									: "date",
							}),
						});
						this.written.set(key, target);
						continue;
					}
					if (write.name) continue;
					previousCreates ??= new Set(operationIds);
					operationWrites.push({
						form: formUuid,
						operation: operation.uuid,
						...target,
						value: write.value,
						currentCaseType,
						operationIds: previousCreates,
					});
					this.written.set(key, target);
				}
				if (operation.action === "create") operationIds.add(operation.uuid);
			}
		}
		const hiddenSites: HiddenWriterSite[] = [];
		for (const field of Object.values(doc.fields)) {
			if (field.kind === "hidden")
				hiddenSites.push(this.hiddenSite(field, hiddenWrites.get(field.uuid)));
			const preload = fieldPreload(field);
			if (preload === undefined) continue;
			const key = propertyKey(preload.caseType, preload.property);
			const readers = this.preloadReaders.get(key) ?? new Set<Field>();
			readers.add(field);
			this.preloadReaders.set(key, readers);
		}
		// A form's opening assignment fills its field from a case's property as
		// a preload does (`casePreload.ts::fieldPreload`), through the same
		// answer class, so its field reads that property too.
		for (const form of Object.values(doc.forms)) {
			for (const assignment of form.openingAssignments ?? []) {
				const field = doc.fields[assignment.field];
				const caseType = openingAssignmentPropertyType(
					doc,
					form.uuid as Uuid,
					assignment,
				);
				const loads = this.openingAssignments.get(assignment.field) ?? [];
				loads.push({
					uuid: assignment.uuid,
					caseType,
					property: assignment.property,
				});
				this.openingAssignments.set(assignment.field, loads);
				if (field === undefined || caseType === undefined) continue;
				const key = propertyKey(caseType, assignment.property);
				const readers = this.preloadReaders.get(key) ?? new Set<Field>();
				readers.add(field);
				this.preloadReaders.set(key, readers);
			}
		}
		this.hiddenWrites = hiddenWrites;
		this.fieldWriters = fieldWriters;
		this.hiddenSites = hiddenSites;
		const hiddenUuids = new Set(hiddenSites.map((site) => site.field.uuid));
		this.siteReads = new Map(
			hiddenSites.map((site) => {
				const expressions =
					site.source === "calculate" && isExpression(site.field.default_value)
						? [site.expression, site.field.default_value]
						: [site.expression];
				// A generated node (a repeat's count, a Connect value) is typed
				// through another slot's expression, which can read any Hidden
				// Value. Use the shared key for all answers in that pass.
				const reads = expressions.some(readsGeneratedNode)
					? undefined
					: expressions.flatMap((expression) =>
							namedUuids(expression, hiddenUuids),
						);
				return [site.field.uuid, reads] as const;
			}),
		);
		this.readsCatalog = new Set(
			hiddenSites.flatMap((site) =>
				// The automatic starting bind can change with its destination.
				site.field.default_value !== undefined ||
				(this.tables && this.openingAssignments.has(site.field.uuid)) ||
				mayReadCatalog(site.expression)
					? [site.field.uuid]
					: [],
			),
		);
		this.operationWrites = operationWrites;
		this.operationsReadHidden = operationWrites.some(
			(write) => namedUuids(write.value, hiddenUuids).length > 0,
		);
	}

	run(): ExpressionInference {
		let state: TypingState = {
			hidden: new Map(
				this.hiddenSites.map((site) => [site.field.uuid, undefined]),
			),
			properties: this.resolveProperties(
				new Map(),
				this.operationWrites.map(() => undefined),
				new Map(),
			),
			operations: this.operationWrites.map(() => undefined),
		};
		// An operation's opinion reads the held classes the settled types
		// give, which can move the types again: settle the types under the
		// held classes the last settlement gave until those stand.
		const tried = new Set<string>();
		for (;;) {
			state = this.settle(state);
			const result = this.finish(state);
			const heldKey = heldSignature(result.hiddenHeld);
			if (
				!this.operationsReadHidden ||
				heldKey === heldSignature(this.operationHeld) ||
				tried.has(heldKey)
			)
				return result;
			tried.add(heldSignature(this.operationHeld));
			this.operationHeld = result.hiddenHeld;
		}
	}

	/** The typing passes from `start` to a fixed point, or to the facts every
	 * state of a cycle shares. */
	private settle(start: TypingState): TypingState {
		let state = start;
		const history: TypingState[] = [state];
		let stateKey = signature(state);
		const seen = new Map<string, number>([[stateKey, 0]]);
		// Every fact ranges over finitely many types, so the passes reach a
		// fixed point or revisit a state: each pass that does neither records a
		// new signature, and there are finitely many.
		for (;;) {
			const next = this.pass(state);
			const key = signature(next);
			if (key === stateKey) {
				state = next;
				break;
			}
			const cycleStart = seen.get(key);
			if (cycleStart !== undefined) {
				// An oscillation keeps only the facts every state of the cycle
				// agrees on; the rest are honestly unknown.
				state = stableAcross([...history.slice(cycleStart), next]);
				break;
			}
			seen.set(key, history.length);
			history.push(next);
			state = next;
			stateKey = key;
		}
		return state;
	}

	/** No property or other Hidden Value can change a catalog-independent
	 * root. A bare calculation with an automatic, untyped, text or datetime bind
	 * copies its source's data type in the typing pass (which reads no
	 * held classes), and its native class in the held pass. Resolve a whole
	 * chain together. A cycle, a writer or a conversion still has to settle. */
	private fixedSourceCopies(analyses: ReadonlyMap<Uuid, HiddenAnalysis>) {
		const ready = new Set<Uuid>();
		const readers = new Map<Uuid, Uuid[]>();
		for (const site of this.hiddenSites) {
			const { field, expression } = site;
			if (site.write || !expression) continue;
			if (
				!mayReadCatalog(expression) &&
				this.siteReads.get(field.uuid)?.length === 0
			) {
				ready.add(field.uuid);
				continue;
			}
			if (
				site.source !== "calculate" ||
				(field.answerType !== undefined &&
					field.answerType !== "untyped" &&
					field.answerType !== "text" &&
					field.answerType !== "datetime") ||
				expression.kind !== "term" ||
				expression.term.kind !== "field" ||
				expression.term.filters !== undefined
			)
				continue;
			const output = analyses.get(field.uuid)?.outputs[0];
			if (!output?.copy || !output.node) continue;
			const targets = readers.get(output.copy) ?? [];
			targets.push(field.uuid);
			readers.set(output.copy, targets);
		}
		const copies = new Map<Uuid, Uuid>();
		for (const source of ready)
			for (const target of readers.get(source) ?? []) {
				copies.set(target, source);
				ready.add(target);
			}
		return copies;
	}

	/** One recomputation of H, then P, then O. */
	private pass(state: TypingState): TypingState {
		// An analysis reads the catalog (where its value can read case data)
		// and the data types of the Hidden Values it names, so one whose facts
		// are unchanged is the previous pass's.
		const catalogKey = propertyTypesKey(state.properties);
		let facts: ExpressionFacts | undefined;
		const analyses = new Map<Uuid, HiddenAnalysis>();
		const typesKey = this.typesKey(state.hidden);
		for (const site of this.hiddenSites) {
			const uuid = site.field.uuid;
			const key = typesKey(uuid);
			const previous = this.passAnalyses.get(uuid);
			if (
				previous?.key === key &&
				(previous.catalogKey === catalogKey || !this.readsCatalog.has(uuid))
			) {
				analyses.set(uuid, previous.analysis);
				continue;
			}
			facts ??= this.facts(
				this.concreteCatalogOf(state.properties),
				state.hidden,
				new Map(),
				new Set(),
			);
			const analysis = this.analyse(site, facts);
			this.passAnalyses.set(uuid, { key, catalogKey, analysis });
			analyses.set(uuid, analysis);
		}
		const needsSubmitted = this.hiddenWrites.size || this.operationsReadHidden;
		if (needsSubmitted && this.textStarts.size) {
			facts ??= this.facts(
				this.concreteCatalogOf(state.properties),
				state.hidden,
				new Map(),
				new Set(),
			);
			this.addTextStarts(analyses, facts);
		}
		const submitted = needsSubmitted
			? submittedOutputs(analyses)
			: new Map<Uuid, readonly SubmittedOutput[]>();
		const properties = this.resolveProperties(
			submitted,
			state.operations,
			state.properties,
		);
		const hidden = new Map<Uuid, CasePropertyDataType | undefined>();
		for (const site of this.hiddenSites)
			hidden.set(
				site.field.uuid,
				this.hiddenDataType(site, analyses.get(site.field.uuid), properties),
			);
		this.stableCopies ??= this.fixedSourceCopies(analyses);
		for (const [target, source] of this.stableCopies)
			hidden.set(target, hidden.get(source));
		const nextCatalog = this.concreteCatalogOf(properties);
		const operations = this.operationWrites.map((write) =>
			this.operationOpinion(write, nextCatalog, hidden, analyses, submitted),
		);
		return { hidden, properties, operations };
	}

	/** Held classes and clock loss over the settled types: both are
	 * fixpoints of their own (a copy holds what it copies), and neither moves
	 * a data type. */
	private finish(state: TypingState): ExpressionInference {
		const caseTypes = this.catalog(state.properties);
		const concrete = concreteCatalog(caseTypes);
		let held = new Map<Uuid, ScalarHeld>();
		let clockLost = new Set<Uuid>();
		const analyses = new Map<Uuid, HiddenAnalysis>();
		// The types are settled, so an analysis reads only the held class and
		// clock of the Hidden Values it names: one whose facts are unchanged is
		// the previous pass's.
		const read = new Map<Uuid, string>();
		const dateTimeBinds = new Map(
			this.hiddenSites.map((site) => [
				site.field.uuid,
				fieldValueType(
					site.field,
					caseTypes,
					fieldCaseWriteViews(this.doc, site.field.uuid),
				) === "datetime",
			]),
		);
		// The first pass reads no held class and no lost clock, as every typing
		// pass did, so an analysis the last typing pass made over these types
		// is already this pass's.
		const catalogKey = propertyTypesKey(state.properties);
		const typesKey = this.typesKey(state.hidden);
		const initialKey = this.heldKey(held, clockLost);
		for (const site of this.hiddenSites) {
			const uuid = site.field.uuid;
			const previous = this.passAnalyses.get(uuid);
			if (
				previous?.key === typesKey(uuid) &&
				(previous.catalogKey === catalogKey || !this.readsCatalog.has(uuid))
			) {
				analyses.set(uuid, previous.analysis);
				read.set(uuid, initialKey(uuid));
			}
		}
		for (let pass = 0; pass <= this.hiddenSites.length + 1; pass += 1) {
			let facts: ExpressionFacts | undefined;
			const heldKey = this.heldKey(held, clockLost);
			for (const site of this.hiddenSites) {
				const uuid = site.field.uuid;
				const key = heldKey(uuid);
				if (read.get(uuid) === key && analyses.has(uuid)) continue;
				facts ??= this.facts(concrete, state.hidden, held, clockLost);
				analyses.set(uuid, this.analyse(site, facts));
				read.set(uuid, key);
			}
			const nextHeld = new Map<Uuid, ScalarHeld>();
			const nextLost = new Set(clockLost);
			for (const site of this.hiddenSites) {
				const { uuid } = site.field;
				const analysis = analyses.get(uuid);
				const dateTimeBind = dateTimeBinds.get(uuid) === true;
				const preloaded = this.openingAssignments.has(uuid);
				nextHeld.set(uuid, heldOf(site, analysis, dateTimeBind, preloaded));
				if (clockIsLost(site, analysis, dateTimeBind)) nextLost.add(uuid);
			}
			for (const [target, source] of this.stableCopies ?? []) {
				const value = nextHeld.get(source);
				if (value !== undefined) nextHeld.set(target, value);
				if (nextLost.has(source)) nextLost.add(target);
			}
			const settled =
				nextLost.size === clockLost.size &&
				[...nextHeld].every(([uuid, value]) => held.get(uuid) === value) &&
				nextHeld.size === held.size;
			held = nextHeld;
			clockLost = nextLost;
			if (settled) break;
		}
		const hiddenTypes = new Map<Uuid, CasePropertyDataType>();
		for (const [uuid, type] of state.hidden)
			if (type !== undefined) hiddenTypes.set(uuid, type);
		const hiddenOpinions = new Map<Uuid, HiddenOpinion>();
		const invalidStartingCasts = this.tables
			? new Map<string, Uuid>()
			: undefined;
		// A visible date keeps its question type regardless of the starting
		// value. Judge its ready actions once after types have settled. It
		// can receive copies, but its default never represents what the
		// worker submits and never contributes to a property agreement.
		if (this.tables) {
			let facts: ExpressionFacts | undefined;
			for (const field of Object.values(this.doc.fields)) {
				if (field.kind !== "date" && field.kind !== "datetime") continue;
				const value = field.default_value;
				if (!isExpression(value) && !this.openingAssignments.has(field.uuid))
					continue;
				facts ??= this.facts(concrete, state.hidden, held, clockLost);
				const analysis = this.analyse(
					{
						field,
						form: formOfField(this.doc, field.uuid),
						source: isExpression(value) ? "default_value" : undefined,
						expression: isExpression(value) ? value : undefined,
						write: undefined,
					},
					facts,
				);
				analyses.set(field.uuid, { ...analysis, visible: true });
			}
			if (this.textStarts.size)
				this.addTextStarts(
					analyses,
					facts ?? this.facts(concrete, state.hidden, held, clockLost),
				);
		}
		const submitted = submittedOutputs(analyses, invalidStartingCasts);
		for (const site of this.hiddenSites) {
			if (site.write === undefined) continue;
			const analysis = analyses.get(site.field.uuid);
			const destination = state.properties.get(
				propertyKey(site.write.caseType, site.write.property),
			)?.type;
			const outputs = (submitted.get(site.field.uuid) ?? []).map((output) =>
				storageOutput(output, destination),
			);
			const { opinion, outputsDisagree } = storageOpinion(outputs);
			hiddenOpinions.set(site.field.uuid, {
				field: site.field.uuid,
				form: site.form,
				...site.write,
				source: site.source,
				outputs: outputs.map(
					({ held: _held, choice: _choice, truthDigit: _digit, ...output }) =>
						output,
				),
				holdsCalendarValues:
					analysis !== undefined && holdsCalendarValues(analysis),
				opinion:
					destination === undefined && onlyTruthDigits(outputs)
						? undefined
						: opinion,
				outputsDisagree,
				wholeType: submitsBoolean(outputs) ? "int" : analysis?.expressionType,
			});
		}
		return {
			caseTypes,
			workerCaseType: usercaseCaseType(
				this.doc,
				[...this.written.values()].flatMap(({ caseType, property }) =>
					caseType === USERCASE_CASE_TYPE ? [property] : [],
				),
			),
			hiddenTypes,
			hiddenHeld: held,
			clockLost,
			writerOpinions: this.writerOpinions(state, hiddenOpinions),
			propertyTypes: this.propertyTypes(state.properties),
			hiddenOpinions,
			submittedOutputs: submitted,
			...(invalidStartingCasts && { invalidStartingCasts }),
			...(invalidStartingCasts?.size && { castInputs: analyses }),
		};
	}

	/** Each reference to a generated node can depend on every answer. Build
	 * that key at most once per pass. The site order is fixed for this run. */
	private readKey(value: (uuid: Uuid) => string) {
		let all: string | undefined;
		return (uuid: Uuid) => {
			const reads = this.siteReads.get(uuid);
			if (reads) return reads.map(value).join(",");
			all ??= this.hiddenSites.map(({ field }) => value(field.uuid)).join(",");
			return all;
		};
	}

	/** The data types of the Hidden Values a Hidden Value names. */
	private typesKey(
		hidden: ReadonlyMap<Uuid, CasePropertyDataType | undefined>,
	) {
		return this.readKey((named) => hidden.get(named) ?? "");
	}

	/** The held class and clock of the Hidden Values a Hidden Value names. */
	private heldKey(
		held: ReadonlyMap<Uuid, ScalarHeld>,
		clockLost: ReadonlySet<Uuid>,
	) {
		return this.readKey(
			(named) => `${held.get(named) ?? ""}${clockLost.has(named) ? "!" : ""}`,
		);
	}

	private hiddenSite(
		field: HiddenField,
		write: HiddenWriterSite["write"],
	): HiddenWriterSite {
		const form = formOfField(this.doc, field.uuid);
		const source: HiddenValueSource | undefined =
			field.calculate !== undefined
				? "calculate"
				: field.default_value !== undefined
					? "default_value"
					: undefined;
		return {
			field,
			form,
			source,
			// A slot holds an expression once the document is assembled; a value
			// still being parsed is no fact yet.
			expression: isExpression(
				source === "calculate" ? field.calculate : field.default_value,
			)
				? source === "calculate"
					? field.calculate
					: field.default_value
				: undefined,
			write,
		};
	}

	private facts(
		caseTypes: readonly CaseType[],
		hidden: ReadonlyMap<Uuid, CasePropertyDataType | undefined>,
		held: ReadonlyMap<Uuid, ScalarHeld>,
		clockLost: ReadonlySet<Uuid>,
	): ExpressionFacts {
		const hiddenTypes = new Map<Uuid, CasePropertyDataType>();
		for (const [uuid, type] of hidden)
			if (type !== undefined) hiddenTypes.set(uuid, type);
		return {
			...this.untyped,
			caseTypes,
			hiddenTypes,
			hiddenHeld: held,
			clockLost,
		};
	}

	/** Recalculate clears a node whose calculation returns the empty
	 * string. A later clock reads a blank there, whatever type that
	 * node's own case destination gave it. Relevance can suppress a
	 * blank answer, but cannot supply a value. The restrictions on an
	 * implicit day write (directHiddenDayWriter) do not apply to reads. */
	private blankClocks?: ReadonlySet<Uuid>;
	private hasOpeningAnswer(field: HiddenField): boolean {
		return (
			field.default_value !== undefined ||
			this.openingAssignments.has(field.uuid)
		);
	}

	private openingPosition(
		form: Uuid,
		field: Uuid,
	): OpeningPosition | undefined {
		let order = this.startingOrder.get(form);
		if (!order) {
			const slice = formSliceOf(this.doc, form);
			if (!slice) return undefined;
			order = openingPositions(slice);
			this.startingOrder.set(form, order);
		}
		return order.get(field);
	}

	private blankClockOutput(output: Expression): boolean {
		if (fixedChoiceText(output) === "") return true;
		const field = writerOfValue(this.doc, output);
		if (field?.kind !== "hidden" || field.answerType !== "datetime")
			return false;
		this.blankClocks ??= this.findBlankClocks();
		return this.blankClocks.has(field.uuid);
	}

	/** Propagate a proven blank through clock copies. Every possible output
	 * must be blank, so a cycle without evidence never joins the worklist.
	 * Only the expression tree itself uses the call stack. */
	private findBlankClocks(): ReadonlySet<Uuid> {
		const blank = new Set<Uuid>();
		const missing = new Map<Uuid, number>();
		const readers = new Map<Uuid, Uuid[]>();
		for (const { field } of this.hiddenSites) {
			if (
				field.answerType !== "datetime" ||
				this.hasOpeningAnswer(field) ||
				!isExpression(field.calculate)
			)
				continue;
			const inputs = new Set<Uuid>();
			let possible = true;
			visitAssignmentOutputs(
				field.calculate,
				[],
				(value) => {
					if (fixedChoiceText(value) === "") return;
					const source = writerOfValue(this.doc, value);
					if (source?.kind === "hidden" && source.answerType === "datetime")
						inputs.add(source.uuid);
					else possible = false;
				},
				"clock",
			);
			if (!possible) continue;
			if (!inputs.size) blank.add(field.uuid);
			else missing.set(field.uuid, inputs.size);
			for (const source of inputs) {
				const targets = readers.get(source) ?? [];
				targets.push(field.uuid);
				readers.set(source, targets);
			}
		}
		for (const source of blank) {
			for (const target of readers.get(source) ?? []) {
				const count = missing.get(target);
				if (count === 1) blank.add(target);
				else if (count !== undefined) missing.set(target, count - 1);
			}
		}
		return blank;
	}

	/** A Text default can itself copy an earlier one. Map iteration
	 * includes those newly discovered sources, once per question. Case
	 * loads arrive after these defaults and cannot replace a capture. */
	private addTextStarts(
		analyses: Map<Uuid, HiddenAnalysis>,
		facts: ExpressionFacts,
	) {
		for (const [uuid, site] of this.textStarts) {
			const position = site.form && this.openingPosition(site.form, uuid);
			if (!position) continue;
			const node: NodeType = { data: "text", held: "string" };
			// A change to the starting text triggers calculations immediately.
			// The editable answer is their later input, after every default.
			analyses.set(uuid, {
				visible: true,
				source: "default_value",
				position: { scope: position.scope, at: Number.MAX_SAFE_INTEGER },
				...(site.expression && {
					opening: this.analyseExpression(site, facts),
				}),
				expressionType: "text",
				whole: node,
				outputs: [
					{
						node,
						path: [],
						type: "text",
						held: "string",
						blank: false,
						isoDateText: false,
						clockLost: false,
					},
				],
				opinion: "text",
				outputsDisagree: false,
			});
		}
	}

	private analyse(site: AnswerSite, facts: ExpressionFacts): HiddenAnalysis {
		const primary = this.analyseExpression(site, facts);
		// A Project column can supply a late case preload. The reviewed
		// document still has its original, table-free assignment semantics.
		if (!this.tables) return primary;
		const loads = this.openingAssignments.get(site.field.uuid);
		if (!loads) return primary;
		// HQ adds a setvalue reading the case node as text. As with a
		// default, Core casts through the receiving bind. An untyped
		// answer retains the property's type, including a calendar day.
		const start: AnswerSite = { ...site, source: "default_value" };
		const cast = heldOf(
			start,
			undefined,
			fieldValueType(
				site.field,
				facts.caseTypes,
				fieldCaseWriteViews(this.doc, site.field.uuid),
			) === "datetime",
		);
		// DateTimeData accepts a date without a clock. Neither it nor
		// DateData proves that arbitrary case text is a valid date. Keep
		// checking the source in that case, even for an explicit bind.
		let data: CasePropertyDataType | undefined;
		let unproven = false;
		let invalidLoads: Uuid[] | undefined;
		for (const load of loads) {
			data =
				load.caseType === undefined
					? undefined
					: casePropertyIn(facts.caseTypes, load.caseType, load.property)
							?.data_type;
			unproven =
				cast === "date" &&
				unprovenDateCast(answerBind(site) === "date" ? "date" : "datetime", {
					type: data,
					held: "string",
					isoDateText: false,
				});
			if (unproven) {
				invalidLoads ??= [];
				invalidLoads.push(load.uuid);
			}
		}
		// All loads must run, even if the last load or a later calculation
		// is the only value a case update will see.
		if (site.field.kind === "hidden" && site.field.calculate !== undefined)
			return invalidLoads ? { ...primary, invalidLoads } : primary;
		const node: NodeType | undefined = data && { data, held: "string" };
		const held = unproven ? "string" : cast;
		const type = unproven ? "text" : hiddenAssignmentType(start, node, true);
		return {
			source: "default_value",
			bind: answerBind(site),
			invalidLoads,
			startingHeld: held,
			// No form default can capture this result. It can still capture
			// the field's earlier default before the record is loaded.
			position: site.form
				? { scope: site.form, at: Number.MAX_SAFE_INTEGER }
				: undefined,
			...(site.source === "default_value" && { opening: primary }),
			expressionType: unproven
				? "text"
				: hiddenAssignmentType(start, node, false),
			whole: node,
			outputs: [
				{
					node,
					path: [],
					type,
					held,
					blank: false,
					isoDateText: false,
					clockLost: false,
				},
			],
			opinion: type,
			outputsDisagree: false,
		};
	}

	private analyseExpression(
		site: AnswerSite,
		facts: ExpressionFacts,
	): HiddenAnalysis {
		const unknown: HiddenAnalysis = {
			expressionType: undefined,
			whole: undefined,
			outputs: [],
			opinion: undefined,
			outputsDisagree: false,
		};
		if (site.source === undefined || site.expression === undefined)
			return unknown;
		const ctx = this.fieldContext(
			{ entity: "field", uuid: site.field.uuid, slot: site.source },
			facts,
		);
		if (ctx === undefined) return unknown;
		const expression = site.expression;
		// A Vellum Hidden Value with no explicit bind type carries whichever
		// leaf was chosen. Its case destination can still take its numeric
		// declaration from the freshly answered branches.
		const write = site.write;
		const transparent =
			answerBind(site) === undefined || answerBind(site) === "untyped";
		const destinationType =
			write && this.declared(write.caseType, write.property)?.data_type;
		const numericDestination =
			write && site.source === "calculate" && transparent
				? numericCopyDestination(expression, ctx, destinationType)
				: undefined;
		const calculatedClock =
			site.source === "calculate" && answerBind(site) === "datetime";
		const startingHeld =
			site.source === "default_value"
				? heldOf(
						site,
						undefined,
						fieldValueType(
							site.field,
							facts.caseTypes,
							fieldCaseWriteViews(this.doc, site.field.uuid),
						) === "datetime",
					)
				: undefined;
		const startingCast =
			this.tables && startingHeld === "date"
				? answerBind(site) === "date"
					? "date"
					: "datetime"
				: undefined;
		const outputs: HiddenAnalysis["outputs"][number][] = [];
		let invalidDefaults: CheckPath[] | undefined;
		const position =
			site.form === undefined
				? undefined
				: this.openingPosition(site.form, site.field.uuid);
		const recordOutput = (output: Expression, path: CheckPath) => {
			const node = typeOf(output, ctx);
			const field =
				output.kind === "term" &&
				output.term.kind === "field" &&
				output.term.role === undefined
					? this.doc.fields[output.term.uuid]
					: undefined;
			const source =
				field?.kind === "hidden" &&
				formOfField(this.doc, field.uuid) === site.form
					? field
					: undefined;
			// Worker input follows all the ready actions. Within the same
			// form or inserted row a visible answer is still blank unless
			// its own default has already run. A parent row may be filled.
			const visible =
				this.tables &&
				site.form &&
				field &&
				field.kind !== "hidden" &&
				caseDataTypeForFieldKind(field.kind) !== undefined
					? this.openingPosition(site.form, field.uuid)
					: undefined;
			// A starting answer can also read the generated count directly.
			const count =
				site.source === "default_value" && output.kind === "term"
					? repeatCountRead(output.term)
					: undefined;
			const carrier =
				site.form && count ? this.openingPosition(site.form, count) : undefined;
			const blank =
				(calculatedClock
					? this.blankClockOutput(output)
					: isBlankLiteral(output)) ||
				(site.source === "default_value" &&
					position !== undefined &&
					visible?.scope === position.scope &&
					field !== undefined &&
					(position.at <= visible.at ||
						!("default_value" in field) ||
						!isExpression(field.default_value))) ||
				(position !== undefined &&
					carrier?.scope === position.scope &&
					!carrier.unresolvedTrigger &&
					position.at <= (carrier.firstTrigger ?? Infinity)) ||
				(source !== undefined &&
					source.calculate === undefined &&
					!this.hasOpeningAnswer(source));
			const copiedNumber =
				numericDestination &&
				copiedNumericOutput(output, ctx, numericDestination);
			let copy =
				source !== undefined &&
				(isExpression(source.calculate) ||
					isExpression(source.default_value) ||
					(this.tables && this.openingAssignments.has(source.uuid))) &&
				!blank &&
				!copiedNumber
					? source.uuid
					: undefined;
			if (
				!blank &&
				!copiedNumber &&
				position &&
				visible?.scope === position.scope &&
				(field?.kind === "text" ||
					field?.kind === "secret" ||
					field?.kind === "barcode")
			) {
				copy = field.uuid;
				this.textStarts.set(copy, {
					field,
					form: site.form,
					source: "default_value",
					expression: isExpression(field.default_value)
						? field.default_value
						: undefined,
					write: undefined,
				});
			}
			// BooleanData.uncast() supplies SetValueAction one digit even
			// when the starting answer will hold that digit as a string.
			const startingDigit =
				site.source === "default_value" &&
				transparent &&
				scalarHeldOf(node) === "boolean";
			const isoDateText = isIsoDateText(output);
			const castText = this.tables && castTextOf(output);
			const unproven =
				!blank &&
				!copy &&
				startingCast &&
				unprovenDateCast(startingCast, {
					type: concreteType(node),
					held: scalarHeldOf(node),
					isoDateText,
					castText,
				});
			if (unproven) {
				invalidDefaults ??= [];
				invalidDefaults.push(path);
			}
			const assigned = blank
				? undefined
				: copiedNumber
					? numericDestination
					: startingDigit
						? "int"
						: hiddenAssignmentType(site, node, true);
			outputs.push({
				path,
				node,
				...(startingDigit && { truthDigit: true as const }),
				held:
					site.source === "calculate"
						? calculatedHeld(answerBind(site), scalarHeldOf(node))
						: unproven
							? "string"
							: startingHeld,
				...(copy !== undefined && { copy }),
				blank,
				isoDateText,
				...(castText && !startingCast && { castText }),
				type: unproven ? "text" : assigned,
				clockLost: node?.clockLost === true,
			});
		};
		visitAssignmentOutputs(
			expression,
			[],
			recordOutput,
			calculatedClock ? "clock" : "all",
		);
		// The full calculation is still checked and emitted. If every
		// possible answer is a Date or blank, the typed node keeps the
		// clock even when a branch Core cannot return would give text.
		// Even an always-blank calculation can be read after a setvalue.
		// SetValueAction casts through DateTimeData on an explicit clock.
		const openingClock: NodeType | undefined =
			calculatedClock &&
			site.field.kind === "hidden" &&
			this.hasOpeningAnswer(site.field)
				? { data: "datetime", held: "date" }
				: undefined;
		const whole =
			calculatedClock &&
			outputs.every(({ blank, node }) => blank || scalarHeldOf(node) === "date")
				? (outputs.find(({ blank }) => !blank)?.node ?? openingClock)
				: typeOf(expression, ctx);
		const { opinion, outputsDisagree } = storageOpinion(outputs);
		// A clock read from another calculated field can already have
		// a known type while its held class is still settling. When all
		// nonblank results supply datetime to this bind, a date fallback
		// such as today() must not give the source the case leaf's day.
		const clockType =
			calculatedClock &&
			opinion === "datetime" &&
			outputs.every(({ blank, type }) => blank || type === "datetime");
		return {
			bind: answerBind(site),
			source: site.source,
			startingHeld,
			startingCast,
			invalidDefaults,
			position,
			...(site.source === "calculate" &&
				isExpression(site.field.default_value) && {
					opening: this.analyseExpression(
						{
							...site,
							source: "default_value",
							expression: site.field.default_value,
							write: undefined,
						},
						facts,
					),
				}),
			expressionType: clockType
				? "datetime"
				: invalidDefaults
					? opinion
					: hiddenAssignmentType(site, whole, false),
			whole,
			outputs,
			opinion,
			outputsDisagree,
		};
	}

	/**
	 * `H` for one Hidden Value. A Hidden Value whose results agree on no type
	 * has none of its own, though the checker may give its whole value the
	 * type of one branch (an unknown branch holds no opinion, and a branch
	 * whose own results disagree is unknown): it takes the type of the
	 * property it saves to where every result fits it, which a text property
	 * its writers are saved to is, and is otherwise unknown.
	 */
	private hiddenDataType(
		site: HiddenWriterSite,
		analysis: HiddenAnalysis | undefined,
		properties: ReadonlyMap<string, PropertyAgreement>,
	): CasePropertyDataType | undefined {
		const destination =
			site.write === undefined
				? undefined
				: properties.get(propertyKey(site.write.caseType, site.write.property))
						?.type;
		if (analysis?.outputsDisagree === true)
			return destination !== undefined &&
				analysis.outputs.every(
					(output) =>
						output.type === undefined ||
						isWriteAssignable(output.type, destination, output.isoDateText),
				)
				? destination
				: undefined;
		const expressionType = analysis?.expressionType;
		if (site.field.answerType === "long" && expressionType === "decimal")
			return expressionType;
		if (destination === undefined) return expressionType;
		return expressionType === undefined ||
			isValueStorageAssignable(expressionType, destination)
			? destination
			: expressionType;
	}

	private operationOpinion(
		write: OperationWrite,
		caseTypes: readonly CaseType[],
		hidden: ReadonlyMap<Uuid, CasePropertyDataType | undefined>,
		writers: ReadonlyMap<Uuid, HiddenAnalysis>,
		submitted: SubmittedOutputs,
	): CasePropertyDataType | undefined {
		// An opening-day slot accepts a day, including ISO-formatted
		// text. A later reader sees datetime metadata.
		const destination =
			write.property === CASE_OPENED_DAY_PROPERTY
				? "date"
				: casePropertyIn(caseTypes, write.caseType, write.property)?.data_type;
		const context = recordQueryContext({
			caseTypes,
			lookupTables: this.tables,
			currentCaseType: write.currentCaseType,
			formFieldTypes: this.formFieldTypes(write.form, hidden),
			calculationOf: (id) => {
				const field = this.doc.fields[id];
				return field?.kind === "hidden" &&
					isExpression(field.calculate) &&
					formOfField(this.doc, id) === write.form
					? field.calculate
					: undefined;
			},
			formFieldHeld: this.operationHeld,
			operationIds: write.operationIds,
		});
		// An operation supplies a value to the destination's storage. A text
		// literal can initialize a single choice, an integer can enter a decimal
		// property, and ISO day text can enter a date. A block that may save
		// text beside a declared number keeps that number's declaration.
		const assignedType = (type: CasePropertyDataType, isoDateText: boolean) =>
			destination !== undefined &&
			(isWriteAssignable(type, destination, isoDateText) ||
				(write.textBesideNumber && type === "text"))
				? destination
				: type;
		// Core converts these answers in the form and submits the result as text.
		if (
			caseWriteNumberText(write.value, (uuid) =>
				context.bindings.formFieldTypes.get(uuid),
			)
		)
			return assignedType("text", false);
		const copiedInto = numericCopyDestination(
			write.value,
			context,
			destination,
		);
		const inferValue = (value: Expression) =>
			inferRecordQuery(value, context, "value", copiedInto);
		const outcome = inferValue(write.value);
		if (caseAssignmentErrors(write.value, outcome.errors).length)
			return undefined;
		// Only an answer saved directly by a Basic follow-up can give its
		// day this way. A calculation returning the answer is a separate write.
		const direct =
			destination === "date" ? writerOfValue(this.doc, write.value) : undefined;
		const writer = direct && writers.get(direct.uuid);
		if (
			direct &&
			writer &&
			submitted.get(direct.uuid)?.length &&
			directHiddenDayWriter(
				this.doc,
				{
					...write,
					field: direct.uuid,
					holdsCalendarValues: holdsCalendarValues(writer),
				},
				write.operation,
			)
		)
			return destination;

		// As in assignmentErrors, only returned answers supply their original
		// results. A mixed Hidden Value can have no read type, leaving the
		// whole expression typed by its fallback alone.
		const outputs: StorageOutput[] = [];
		const fitted =
			destination !== undefined && FITTED_PROPERTY_TYPES.has(destination);
		// A copy may acquire its choice type a pass after a mixed branch
		// provisionally inferred text. Let the real writers settle it anew.
		const inferredText =
			destination === "text" &&
			!isWritableStandardCaseProperty(write.property) &&
			this.declared(write.caseType, write.property)?.data_type === undefined;
		let reconsiderText = false;
		let usesSubmitted = false;
		let everyIsoDateText = true;
		visitAssignmentOutputs(write.value, [], (output) => {
			const isoDateText = isIsoDateText(output);
			if (!isoDateText) everyIsoDateText = false;
			const type = concreteType(inferValue(output).type);
			const results =
				output.kind === "term" &&
				output.term.kind === "field" &&
				output.term.role === undefined
					? submitted.get(output.term.uuid)
					: undefined;
			const choice = inferredText && results?.some((result) => result.choice);
			if (
				results?.length &&
				// A single choice receives a returned Hidden Value as a
				// whole answer (assignmentValues). Unpack its alternatives
				// only for a destination that checks them individually or
				// to discover storage when none has been chosen yet.
				((type === undefined && destination !== "single_select") ||
					destination === undefined ||
					choice ||
					fitted ||
					submitsBoolean(results)) &&
				// A copied case value already has its numeric destination's
				// type in the record walk. Keep checking the other branches.
				!(copiedInto && copiedNumericOutput(output, context, copiedInto))
			) {
				usesSubmitted = true;
				if (choice) reconsiderText = true;
				for (const result of results)
					outputs.push(storageOutput(result, choice ? undefined : destination));
				return;
			}
			outputs.push({ type, blank: false, isoDateText });
		});
		let resolved = concreteType(outcome.type);
		if (destination === undefined && onlyTruthDigits(outputs)) return undefined;
		// Record comparisons may keep the first comparable type. Storage
		// has to fit every result, including a fraction beside an integer
		// and free text beside a choice.
		if (usesSubmitted || outputs.length > 1) {
			if (
				fitted &&
				outputs.every(
					({ type, blank, isoDateText }) =>
						blank ||
						(type !== undefined &&
							isWriteAssignable(type, destination, isoDateText)),
				)
			)
				return destination;
			const { opinion, types } = storageOpinion(outputs);
			if (types.length) {
				// A mixed result can be kept as text without every branch
				// fitting a single choice. A plain text branch still can.
				if (opinion === undefined && joinsAsText(types))
					return write.textBesideNumber && destination !== undefined
						? destination
						: "text";
				resolved = opinion;
			}
		}
		if (
			reconsiderText &&
			(resolved === "single_select" || resolved === "multi_select")
		)
			return resolved;
		return resolved === undefined
			? undefined
			: assignedType(resolved, everyIsoDateText);
	}

	private readonly formFieldTypeCache = new WeakMap<
		ReadonlyMap<Uuid, CasePropertyDataType | undefined>,
		Map<Uuid, ReadonlyMap<Uuid, CasePropertyDataType | "_any" | undefined>>
	>();
	/** A form's answers as an operation reads them: a question its kind's
	 * type, a Hidden Value its `H`, unknown where `H` is. */
	private formFieldTypes(
		formUuid: Uuid,
		hidden: ReadonlyMap<Uuid, CasePropertyDataType | undefined>,
	): ReadonlyMap<Uuid, CasePropertyDataType | "_any" | undefined> {
		let byForm = this.formFieldTypeCache.get(hidden);
		if (byForm === undefined) {
			byForm = new Map();
			this.formFieldTypeCache.set(hidden, byForm);
		}
		const cached = byForm.get(formUuid);
		if (cached !== undefined) return cached;
		const slice = formSliceOf(this.doc, formUuid);
		const inventory = slice && operationFields(slice);
		const result =
			inventory === undefined
				? new Map<Uuid, CasePropertyDataType>()
				: operationFieldTypes(
						inventory,
						inventory.hidden.map((uuid) => hidden.get(uuid)),
					);
		byForm.set(formUuid, result);
		return result;
	}

	/** `P` for every written or declared property, from the current opinions.
	 * `previous` is the last pass's `P`, which says what a Hidden Value that
	 * opens on a property binds as (the type of the property it writes). */
	private resolveProperties(
		submitted: SubmittedOutputs,
		operations: readonly (CasePropertyDataType | undefined)[],
		previous: ReadonlyMap<string, PropertyAgreement>,
	): ReadonlyMap<string, PropertyAgreement> {
		const visible = new Map<
			string,
			Map<CasePropertyDataType, PropertyTypeOrigin>
		>();
		const add = (
			key: string,
			type: CasePropertyDataType | undefined,
			origin: PropertyTypeOrigin,
		): void => {
			if (type === undefined) return;
			let byType = visible.get(key);
			if (byType === undefined) {
				byType = new Map();
				visible.set(key, byType);
			}
			if (!byType.has(type)) byType.set(type, origin);
		};
		for (const writer of this.fieldWriters)
			if (writer.field.kind !== "hidden" || writer.projectedType !== undefined)
				add(
					propertyKey(writer.caseType, writer.property),
					writer.projectedType ?? caseDataTypeForFieldKind(writer.field.kind),
					{ kind: "field", field: writer.field.uuid },
				);
		this.operationWrites.forEach((write, index) => {
			add(propertyKey(write.caseType, write.property), operations[index], {
				kind: "operation",
				form: write.form,
				operation: write.operation,
			});
		});
		const hidden = new Map<
			string,
			{
				/** Each writer's agreed type, or every type its results name where
				 * they agree on none. */
				types: Set<CasePropertyDataType>;
				outputs: SubmittedOutput[];
				fields: Uuid[];
			}
		>();
		for (const site of this.hiddenSites) {
			const submittedValues = submitted.get(site.field.uuid);
			if (site.write === undefined || submittedValues === undefined) continue;
			const outputs = submittedValues.map((output) => storageOutput(output));
			const { types } = storageOpinion(outputs);
			if (types.length === 0) continue;
			const key = propertyKey(site.write.caseType, site.write.property);
			let entry = hidden.get(key);
			if (entry === undefined) {
				entry = { types: new Set(), outputs: [], fields: [] };
				hidden.set(key, entry);
			}
			for (const type of types) entry.types.add(type);
			for (const output of outputs) entry.outputs.push(output);
			entry.fields.push(site.field.uuid);
		}
		const result = new Map<string, PropertyAgreement>();
		/** Storage keeps the text each writer submits. A receiving question
		 * does its own cast against the particular value it opens on. */
		const join = (
			key: string,
			types: Iterable<CasePropertyDataType>,
		): PropertyAgreement | undefined => {
			const named = [...new Set(types)];
			if (!joinsAsText(named)) return undefined;
			const castBy = this.castingReader(key, previous);
			return {
				type: "text",
				origin: { kind: "joined", types: [...named].sort() },
				...(castBy && { castBy }),
			};
		};
		const resolve = (caseType: string, property: string): void => {
			const key = propertyKey(caseType, property);
			if (result.has(key)) return;
			// The case's own location is a text column whatever writes it
			// (`standardCaseProperties.ts::WRITABLE_STANDARD_CASE_PROPERTIES`).
			if (property === CASE_LOCATION_PROPERTY) {
				result.set(key, { type: "text", origin: { kind: "standard" } });
				return;
			}
			const declared = this.declared(caseType, property);
			if (declared?.data_type !== undefined) {
				result.set(key, {
					type: declared.data_type,
					origin: { kind: "declared" },
				});
				return;
			}
			// A label alone cannot change the type of a standard column.
			if (isStandardCaseListProperty(property)) {
				result.set(key, {
					type: STANDARD_CASE_LIST_PROPERTY_DATA_TYPES[property],
					origin: { kind: "standard" },
				});
				return;
			}
			const opinions = visible.get(key);
			const hiddenEntry = hidden.get(key);
			if (opinions !== undefined && opinions.size > 0) {
				const agreed = agreedStorageType(opinions.keys());
				const origin = agreed === undefined ? undefined : opinions.get(agreed);
				if (agreed === undefined || origin === undefined) {
					const joined = join(key, [
						...opinions.keys(),
						...(hiddenEntry?.types ?? []),
					]);
					result.set(
						key,
						joined ?? {
							type: undefined,
							origin: undefined,
							writersDisagree: true,
						},
					);
					return;
				}
				// Hidden Values that save what the others' type can't hold join
				// them, on the one type every one of them is stored as, or as
				// text; otherwise each such Hidden Value is its own finding.
				const misfit =
					hiddenEntry?.outputs.some(
						(output) =>
							output.type !== undefined &&
							!isWriteAssignable(output.type, agreed, output.isoDateText),
					) ?? false;
				if (misfit && hiddenEntry !== undefined) {
					const every = [...opinions.keys(), ...hiddenEntry.types];
					const together = agreedStorageType(every);
					if (together !== undefined) {
						result.set(key, {
							type: together,
							origin: opinions.get(together) ?? {
								kind: "hidden",
								fields: hiddenEntry.fields,
							},
						});
						return;
					}
					const joined = join(key, every);
					if (joined !== undefined) {
						result.set(key, joined);
						return;
					}
				}
				result.set(key, { type: agreed, origin });
				return;
			}
			const agreed =
				hiddenEntry === undefined || onlyTruthDigits(hiddenEntry.outputs)
					? undefined
					: agreedStorageType(hiddenEntry.types);
			if (agreed !== undefined && hiddenEntry !== undefined) {
				result.set(key, {
					type: agreed,
					origin: { kind: "hidden", fields: hiddenEntry.fields },
				});
				return;
			}
			const joined =
				hiddenEntry === undefined ? undefined : join(key, hiddenEntry.types);
			result.set(key, joined ?? { type: undefined, origin: undefined });
		};
		for (const { caseType, property } of this.written.values())
			resolve(caseType, property);
		for (const caseType of this.declaredTypes)
			for (const property of caseType.properties)
				resolve(caseType.name, property.name);
		return result;
	}

	/**
	 * The first field whose starting value is the property's value under an
	 * answer class that casts it (`SetValueAction.java::processAction`): a
	 * question of a number, date, time or location kind, or a Hidden Value
	 * bound to such a type because it saves to another property of that
	 * type (`fieldValueType`). A Hidden Value that saves back to this same
	 * property binds as this property's own type and casts nothing.
	 */
	private castingReader(
		key: string,
		previous: ReadonlyMap<string, PropertyAgreement>,
	): CastingReader | undefined {
		for (const field of this.preloadReaders.get(key) ?? []) {
			let type: CasePropertyDataType | undefined;
			if (field.kind === "hidden") {
				const write = this.hiddenWrites.get(field.uuid);
				const written =
					write === undefined
						? undefined
						: propertyKey(write.caseType, write.property);
				type =
					written === undefined || written === key
						? undefined
						: previous.get(written)?.type;
			} else type = caseDataTypeForFieldKind(field.kind);
			if (type !== undefined && CASTING_PROPERTY_TYPES.has(type))
				return { field: field.uuid, type };
		}
		return undefined;
	}

	private declared(
		caseType: string,
		property: string,
	): CaseProperty | undefined {
		return casePropertyIn(this.declaredTypes, caseType, property);
	}

	private catalogMemo:
		| { readonly key: string; readonly concrete: readonly CaseType[] }
		| undefined;
	/** The concrete catalog for one `P`. It reads only each property's data
	 * type, so passes that leave every type unchanged share one catalog, and
	 * the facts built over it stay shared too. */
	private concreteCatalogOf(
		properties: ReadonlyMap<string, PropertyAgreement>,
	): readonly CaseType[] {
		const key = propertyTypesKey(properties);
		if (this.catalogMemo?.key !== key)
			this.catalogMemo = {
				key,
				concrete: concreteCatalog(this.catalog(properties)),
			};
		return this.catalogMemo.concrete;
	}

	/** The effective catalog for one `P`. */
	private catalog(
		properties: ReadonlyMap<string, PropertyAgreement>,
	): readonly CaseType[] {
		const result: CaseType[] = [];
		const byCaseType = new Map<string, string[]>();
		for (const { caseType, property } of this.written.values()) {
			const names = byCaseType.get(caseType) ?? [];
			names.push(property);
			byCaseType.set(caseType, names);
		}
		for (const caseType of this.declaredTypes) {
			const declaredNames = new Set(
				caseType.properties.map((property) => property.name),
			);
			const entries: CaseProperty[] = caseType.properties.map((property) => {
				if (property.name === CASE_LOCATION_PROPERTY)
					return { ...property, data_type: "text" };
				if (property.data_type !== undefined) return property;
				const derived = properties.get(
					propertyKey(caseType.name, property.name),
				)?.type;
				return derived === undefined
					? property
					: { ...property, data_type: derived };
			});
			for (const name of Object.keys(STANDARD_CASE_LIST_PROPERTY_DATA_TYPES)) {
				if (declaredNames.has(name) || !isStandardCaseListProperty(name))
					continue;
				entries.push({
					name,
					label: proseText(standardCasePropertyDisplayLabel(name)),
					data_type: STANDARD_CASE_LIST_PROPERTY_DATA_TYPES[name],
				});
			}
			for (const property of byCaseType.get(caseType.name) ?? []) {
				if (declaredNames.has(property) || isStandardCaseListProperty(property))
					continue;
				declaredNames.add(property);
				const derived = properties.get(
					propertyKey(caseType.name, property),
				)?.type;
				entries.push({
					name: property,
					label: proseText(property),
					...(derived !== undefined && { data_type: derived }),
				});
			}
			result.push({ ...caseType, properties: entries });
		}
		return result;
	}

	private writerOpinions(
		state: TypingState,
		hiddenOpinions: ReadonlyMap<Uuid, HiddenOpinion>,
	): ReadonlyMap<
		string,
		ReadonlyMap<string, ReadonlySet<CasePropertyDataType>>
	> {
		const result = new Map<string, Map<string, Set<CasePropertyDataType>>>();
		const add = (
			caseType: string,
			property: string,
			type: CasePropertyDataType | undefined,
		): void => {
			let byProperty = result.get(caseType);
			if (byProperty === undefined) {
				byProperty = new Map();
				result.set(caseType, byProperty);
			}
			let types = byProperty.get(property);
			if (types === undefined) {
				types = new Set();
				byProperty.set(property, types);
			}
			// A question or Hidden Value accepted as the source of an
			// opening day agrees with the other writers on the day slot.
			if (type !== undefined)
				types.add(
					property === CASE_OPENED_DAY_PROPERTY && type === "datetime"
						? "date"
						: type,
				);
		};
		for (const writer of this.fieldWriters) {
			if (
				writer.field.kind !== "hidden" ||
				writer.projectedType !== undefined
			) {
				// A visible question's kind is its opinion, and the property's
				// agreed type where that type stores it, as an operation's is: an
				// integer question beside a decimal property adds `decimal`, and
				// one beside a property its writers are saved to as text adds
				// `text`.
				const kindType =
					writer.projectedType ?? caseDataTypeForFieldKind(writer.field.kind);
				const destination = state.properties.get(
					propertyKey(writer.caseType, writer.property),
				)?.type;
				add(
					writer.caseType,
					writer.property,
					kindType !== undefined &&
						destination !== undefined &&
						(isAnswerWriteAssignable(kindType, destination) ||
							(writer.textBesideNumber && kindType === "text"))
						? destination
						: kindType,
				);
				continue;
			}
			// A Hidden Value supplies a value to the property's storage, as an
			// operation does: an opinion its agreed type takes is that type. One
			// the agreed type does not take adds nothing here, since
			// `HIDDEN_VALUE_WRITER_TYPE_MISMATCH` names that Hidden Value alone and
			// a correct writer beside it stays admitted. Where nothing types the
			// property, a Hidden Value whose results agree on no type adds each
			// of their types, so the disagreement is the property's.
			const hiddenWriter = hiddenOpinions.get(writer.field.uuid);
			const opinion = hiddenWriter?.opinion;
			const destination =
				writer.property === CASE_OPENED_DAY_PROPERTY && opinion !== "datetime"
					? "date"
					: state.properties.get(propertyKey(writer.caseType, writer.property))
							?.type;
			if (destination === undefined) {
				if (hiddenWriter?.outputsDisagree === true)
					for (const output of hiddenWriter.outputs)
						add(writer.caseType, writer.property, output.type);
				else add(writer.caseType, writer.property, opinion);
			} else if (
				opinion !== undefined &&
				(isWriteAssignable(opinion, destination, false) ||
					(writer.textBesideNumber && opinion === "text") ||
					(opinion === "datetime" &&
						destination === "date" &&
						hiddenWriter !== undefined &&
						directHiddenDayWriter(this.doc, hiddenWriter)))
			)
				add(writer.caseType, writer.property, destination);
			else if (
				hiddenWriter?.outputsDisagree === true &&
				hiddenWriter.outputs.every(
					(output) =>
						output.type === undefined ||
						(writer.textBesideNumber && output.type === "text") ||
						isWriteAssignable(output.type, destination, output.isoDateText),
				)
			)
				add(writer.caseType, writer.property, destination);
			else add(writer.caseType, writer.property, undefined);
		}
		this.operationWrites.forEach((write, index) => {
			const type = state.operations[index];
			// Where an independent writer really does require text, a
			// choice contributes the text the device submits.
			const asText =
				(type === "multi_select" || type === "single_select") &&
				state.properties.get(propertyKey(write.caseType, write.property))
					?.type === "text";
			add(write.caseType, write.property, asText ? "text" : type);
		});
		return result;
	}

	private propertyTypes(
		properties: ReadonlyMap<string, PropertyAgreement>,
	): ReadonlyMap<string, ReadonlyMap<string, PropertyAgreement>> {
		const result = new Map<string, Map<string, PropertyAgreement>>();
		const named = new Map<string, { caseType: string; property: string }>(
			this.written,
		);
		for (const caseType of this.declaredTypes)
			for (const property of caseType.properties)
				named.set(propertyKey(caseType.name, property.name), {
					caseType: caseType.name,
					property: property.name,
				});
		for (const [key, { caseType, property }] of named) {
			const agreement = properties.get(key);
			if (agreement === undefined) continue;
			let byProperty = result.get(caseType);
			if (byProperty === undefined) {
				byProperty = new Map();
				result.set(caseType, byProperty);
			}
			byProperty.set(property, agreement);
		}
		return result;
	}
}

/** Inference reads concrete opinions only: an untyped property is absent, so
 * reading it is unknown rather than text. */
function concreteCatalog(caseTypes: readonly CaseType[]): readonly CaseType[] {
	return caseTypes.map((caseType) => ({
		...caseType,
		properties: caseType.properties.filter(
			(property) => property.data_type !== undefined,
		),
	}));
}

function heldOf(
	site: AnswerSite,
	analysis: HiddenAnalysis | undefined,
	dateTimeBind: boolean,
	preloaded = false,
): ScalarHeld {
	// HQ adds a case preload as its own ready action. SetValueAction
	// casts a preloaded clock to a Date even without a default or formula.
	if (site.source === undefined && analysis?.startingHeld !== undefined)
		return analysis.startingHeld;
	if (site.source === undefined)
		return preloaded && (dateTimeBind || answerBind(site) === "date")
			? "date"
			: "string";
	if (answerBind(site) === "boolean") return "boolean";
	if (site.source === "default_value") {
		switch (answerBind(site)) {
			case "int":
			case "long":
			case "decimal":
				return "number";
			case "date":
			case "datetime":
				return "date";
			default:
				return dateTimeBind ? "date" : "string";
		}
	}
	return (
		calculatedHeld(answerBind(site), scalarHeldOf(analysis?.whole)) ?? "string"
	);
}

function calculatedHeld(
	bind: HiddenField["answerType"],
	held: ScalarHeld | undefined,
): ScalarHeld | undefined {
	if (bind === "boolean") return "boolean";
	if (
		held === "date" &&
		(bind === "time" || bind === "single_select" || bind === "multi_select")
	)
		return "string";
	// Recalculate.wrapData: the result's own class decides, the bind only
	// whether a Date keeps its clock.
	return held;
}

function clockIsLost(
	site: HiddenWriterSite,
	analysis: HiddenAnalysis | undefined,
	dateTimeBind: boolean,
): boolean {
	if (site.source === undefined || analysis === undefined) return false;
	if (analysis.whole?.clockLost === true) return true;
	for (const output of analysis.outputs) {
		if (output.clockLost) return true;
		if (dateTimeBind) continue;
		// A Date under xsd:string: DateData rounds it to the day (calculate),
		// or StringData keeps its day text (default). A date is a day by
		// meaning; a date and time, or a value of unknown type, loses its clock.
		const data = scalarDataType(output.node?.data);
		if (
			scalarHeldOf(output.node) === "date" &&
			(data === undefined || data === ANY_TYPE || data === "datetime")
		)
			return true;
	}
	return false;
}

/** The data type of every property, as one comparable string: the only fact
 * of `P` the catalog an analysis reads depends on. */
function propertyTypesKey(
	properties: ReadonlyMap<string, PropertyAgreement>,
): string {
	return JSON.stringify(
		[...properties].map(([key, agreement]) => [key, agreement.type ?? null]),
	);
}

/** Node and term kinds that read answers, literals and pure operations only:
 * typing them never consults the case catalog. */
const CATALOG_FREE_KINDS: ReadonlySet<string> = new Set([
	"term",
	"field",
	"literal",
	"choice",
	"arith",
	"concat",
	"coalesce",
	"if",
	"switch",
	"eq",
	"neq",
	"gt",
	"gte",
	"lt",
	"lte",
	"and",
	"or",
	"not",
	"today",
	"now",
	"negate",
	"double",
	"date-coerce",
	"datetime-coerce",
	"date-add",
	"format-date",
	"is-blank",
	"call",
]);

/** Whether an expression holds anything outside `CATALOG_FREE_KINDS`, read
 * anywhere in its tree. */
function mayReadCatalog(expression: Expression | undefined): boolean {
	const visit = (value: unknown): boolean => {
		if (Array.isArray(value)) return value.some(visit);
		if (typeof value !== "object" || value === null) return false;
		const kind = (value as { kind?: unknown }).kind;
		if (typeof kind === "string" && !CATALOG_FREE_KINDS.has(kind)) return true;
		return Object.values(value).some(visit);
	};
	return visit(expression);
}

/** The question a case write saves as is: its whole value is a read of the
 * question with no filter and no role, in any spelling, or the
 * `capture-link` of a capture. */
function writerOfValue(
	doc: BlueprintDoc,
	value: Expression,
): Field | undefined {
	if (value.kind !== "term") return undefined;
	const term = value.term;
	const uuid =
		term.kind === "field" &&
		term.role === undefined &&
		term.filters === undefined
			? term.uuid
			: term.kind === "capture-link"
				? term.field
				: undefined;
	return uuid === undefined ? undefined : doc.fields[uuid];
}

function readsGeneratedNode(expression: Expression | undefined): boolean {
	let found = false;
	const visit = (value: unknown): void => {
		if (found) return;
		if (Array.isArray(value)) for (const item of value) visit(item);
		else if (typeof value === "object" && value !== null) {
			if ((value as { kind?: unknown }).kind === "form-node") found = true;
			else for (const item of Object.values(value)) visit(item);
		}
	};
	visit(expression);
	return found;
}

/** Every uuid of `candidates` an expression names anywhere in its tree. */
function namedUuids(
	expression: Expression | undefined,
	candidates: ReadonlySet<Uuid>,
): Uuid[] {
	const found = new Set<Uuid>();
	const visit = (value: unknown): void => {
		if (typeof value === "string") {
			if (candidates.has(value as Uuid)) found.add(value as Uuid);
		} else if (Array.isArray(value)) for (const item of value) visit(item);
		else if (typeof value === "object" && value !== null)
			for (const item of Object.values(value)) visit(item);
	};
	visit(expression);
	return [...found].sort();
}

/** A map of held classes, as one comparable string. */
function heldSignature(held: ReadonlyMap<Uuid, ScalarHeld>): string {
	return JSON.stringify([...held].sort(([a], [b]) => (a < b ? -1 : 1)));
}

function signature(state: TypingState): string {
	return JSON.stringify([
		[...state.hidden].map(([uuid, type]) => [uuid, type ?? null]),
		[...state.properties].map(([key, agreement]) => [
			key,
			agreement.type ?? null,
		]),
		state.operations.map((type) => type ?? null),
	]);
}

function stableAcross(states: readonly TypingState[]): TypingState {
	const [first] = states;
	const hidden = new Map<Uuid, CasePropertyDataType | undefined>();
	for (const [uuid, type] of first.hidden)
		hidden.set(
			uuid,
			states.every((state) => state.hidden.get(uuid) === type)
				? type
				: undefined,
		);
	const properties = new Map<string, PropertyAgreement>();
	for (const [key, agreement] of first.properties)
		properties.set(
			key,
			states.every(
				(state) => state.properties.get(key)?.type === agreement.type,
			)
				? agreement
				: { type: undefined, origin: undefined },
		);
	const operations = first.operations.map((type, index) =>
		states.every((state) => state.operations[index] === type)
			? type
			: undefined,
	);
	return { hidden, properties, operations };
}
