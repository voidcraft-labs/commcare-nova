import { entryOperationCaseType } from "./advancedEntryDatums";
import { partsAnswer } from "./answers";
// lib/domain/caseWriteViews.ts
//
// A field's "Saves to": the writes of the form's case operations that save
// the field's answer as it is. A form writes case data only through its case
// operations; a field holds no destination of its own, so what a field saves
// to is a view of those writes, read here and nowhere else.
//
// A write belongs to a field's view exactly when the value it saves (an
// operation's `name`, its `owner`, or a `writes[].value`) is the field's
// answer alone: `term field{uuid}` with no filters and no role, in any
// spelling, or `term capture-link{field}`, the link to a captured file. A
// value that reads the field inside a larger expression saves something
// computed from the answer, not the answer, and is not in the view.
//
// A form's case operations save only that form's own answers, so a field's
// views are read from the field's own form. A form's views are an answer of
// its slice, the own arm's case type and the case type catalog
// (`formSlice.ts`), so a form an edit elsewhere left as it was keeps them.

import type { BlueprintDoc, CaseType } from "./blueprint";
import { isAdvancedCaseIndexIdentifier } from "./caseOperationIdentifiers";
import type { CasePropertyDataType } from "./casePropertyTypes";
import { basicScalarAnswer } from "./caseTypes";
import { columnPropertyScope } from "./columnRelation";
import { copiesRestoredCalendarDay } from "./expression/chosenCase";
import { isClockKeepingDate } from "./expression/datePattern";
import { resolveRelationDestination } from "./expression/relationDestination";
import type {
	Expression,
	FormCaseEffectRef,
	FormExpressionSlotRef,
	RelationStep,
} from "./expression/types";
import { formOfField } from "./fieldForm";
import type { fieldValueType } from "./fieldValueType";
import {
	firstModuleListingForm,
	firstOrderedModuleListingForm,
} from "./formMembership";
import { type FormSlice, formSliceOf } from "./formSlice";
import {
	CASE_LOADING_FORM_TYPES,
	type CaseOperation,
	type CaseOperationWrite,
	type CaseWriteKey,
	type CaseWriteVia,
	caseOperationRunsPerSelectedCase,
	caseWriteKeyOf,
	type FormType,
	RESERVED_CASE_OPERATION_TYPES,
	sameCaseWriteKey,
} from "./forms";
import { caseSelectionCardinality } from "./modules";
import {
	CASE_OPENED_DAY_PROPERTY,
	isSavedCaseMetadataWrite,
	isWritableStandardCaseProperty,
} from "./standardCaseProperties";
import type { Uuid } from "./uuid";

/** HQ follows this literal path on the worker's restored case. The app's
 * relationship catalog describes links its forms create and can never list
 * every target already present in a project. */
export function linkedWritePropertyScope(
	doc: BlueprintDoc,
	form: Uuid,
	operation: CaseOperation,
	write: CaseOperationWrite,
	caseTypes: readonly CaseType[],
) {
	const types = new Set(
		caseTypes
			.filter((type) =>
				type.properties.some((property) => property.name === write.property),
			)
			.map((type) => type.name),
	);
	for (const entry of Object.values(doc.forms)) {
		if (entry.uuid !== form && entry.shadowOf?.form !== form) continue;
		const origin = entryOperationCaseType(doc, entry.uuid, operation);
		for (const type of columnPropertyScope(write, origin, caseTypes).types)
			types.add(type);
	}
	return { types: [...types], open: true };
}

/** Link prefixes the basic Case Management editor keeps. */
export function isCaseWriteConnection(identifier: string): boolean {
	return (
		identifier === "parent" || identifier === "host" || identifier === "user"
	);
}

/** An advanced load accepts the HQ property-path grammar on each link.
 * The name also appears in the submitted form and the worker's lookup. */
export function isAdvancedWriteConnection(identifier: string): boolean {
	return (
		/^[A-Za-z][\p{L}\p{N}_-]*$/u.test(identifier) &&
		isAdvancedCaseIndexIdentifier(identifier)
	);
}

export function isLinkedRecordWritePath(
	via: CaseWriteVia | undefined,
): via is CaseWriteVia {
	return (
		!!via?.length &&
		via.every(
			(step) =>
				isAdvancedWriteConnection(step.identifier) &&
				step.throughCaseType === undefined,
		)
	);
}

/** The emitted update key follows these links by name. A type on a
 * cataloged parent or host step supplies authoring context only. */
export function followsRestoredWritePath(write: CaseOperationWrite): boolean {
	return (
		write.fromLinkedRecord === true ||
		write.via?.every(
			({ identifier }) => identifier === "parent" || identifier === "host",
		) === true
	);
}

/** The basic linked write whose native case block remains even when no answer is present. */
export function isParentUserWritePath(
	via: readonly RelationStep[] | undefined,
): boolean {
	return (
		via?.length === 2 &&
		via[0].identifier === "parent" &&
		via[1].identifier === "user"
	);
}

/** HQ follows each literal index without type filtering. Both steps must
 * have one declared destination without relying on a qualifier. */
export function parentUserWriteCaseTypes(
	via: readonly RelationStep[] | undefined,
	origin: string,
	caseTypes: readonly CaseType[],
): readonly [intermediate: string, terminal: string] | undefined {
	if (!via || !isParentUserWritePath(via)) return undefined;
	const parent = resolveRelationDestination(
		{ kind: "ancestor", via: [{ identifier: "parent" }] },
		origin,
		caseTypes,
	);
	if (!parent.ok) return undefined;
	const user = resolveRelationDestination(
		{ kind: "ancestor", via: [{ identifier: "user" }] },
		parent.caseType,
		caseTypes,
	);
	if (!user.ok) return undefined;
	const types = [origin, parent.caseType, user.caseType];
	if (
		new Set(types).size !== types.length ||
		types.some((type) => RESERVED_CASE_OPERATION_TYPES.has(type)) ||
		(via[0].throughCaseType !== undefined &&
			via[0].throughCaseType !== parent.caseType) ||
		(via[1].throughCaseType !== undefined &&
			via[1].throughCaseType !== user.caseType)
	)
		return undefined;
	return [parent.caseType, user.caseType];
}

/** Which value of its operation a write saves. */
export type FieldCaseWriteSlot = "name" | "owner" | "write";

/**
 * Where a write lands relative to the form: the form's own case, a case
 * above it (`via`), a case the form creates beneath its own, the worker's
 * own record, or any other case an operation targets.
 */
export type FieldCaseWriteDestination =
	| "own"
	| "ancestor"
	| "child"
	| "worker-record"
	| "other";

export interface FieldCaseWriteView {
	readonly formUuid: Uuid;
	readonly operationUuid: Uuid;
	readonly slot: FieldCaseWriteSlot;
	/** The case type the write lands on: `via`'s destination when present. */
	readonly caseType: string;
	/** `case_name` for the name slot, `owner_id` for the owner slot. */
	readonly property: string;
	readonly fromLinkedRecord?: true;
	readonly via?: CaseWriteVia;
	readonly onlyIfChanged: boolean;
	/** The value is `capture-link`, not a bare read. */
	readonly link: boolean;
	/** An explicit projection of the question's calendar day. */
	readonly calendarDay?: true;
	/** A Basic question supplying a fixed text column. The gate checks
	 * the physical slot before the first publish records its placement. */
	readonly basicScalar?: "direct" | "guarded";
	readonly untypedAnswer?: true;
	/** A marked update leaf whose name also identifies case metadata. */
	readonly savedMetadata?: true;
	readonly destination: FieldCaseWriteDestination;
}

/**
 * The address of one view's write: its operation, its slot, and for a
 * `writes[]` entry the write's key. A planner names the write it replaces
 * or removes through it.
 */
export interface FieldCaseWriteViewKey {
	readonly operationUuid: Uuid;
	readonly slot: FieldCaseWriteSlot;
	readonly key?: CaseWriteKey;
}

/** The key of `view`. */
export function fieldCaseWriteViewKey(
	view: FieldCaseWriteView,
): FieldCaseWriteViewKey {
	return view.slot === "write"
		? {
				operationUuid: view.operationUuid,
				slot: "write",
				key:
					view.via === undefined
						? { property: view.property }
						: { property: view.property, via: view.via },
			}
		: { operationUuid: view.operationUuid, slot: view.slot };
}

/** Where one value of an operation saves: the operation, its slot, and for
 *  a `writes[]` entry the cases its `via` walks. */
export interface CaseWriteValueAt {
	readonly operationUuid: Uuid;
	readonly slot: FieldCaseWriteSlot;
	readonly via?: CaseWriteVia;
}

/** Whether `view` is the view of the value `at` saves to `property`: one
 *  operation can save one property name on its own case and on a case above
 *  it, each its own view with its own destination type. */
export function isViewAt(
	view: FieldCaseWriteView,
	at: CaseWriteValueAt,
	property: string,
): boolean {
	return (
		view.operationUuid === at.operationUuid &&
		view.slot === at.slot &&
		sameCaseWriteKey(
			{
				property: view.property,
				...(view.via !== undefined && { via: view.via }),
			},
			{ property, ...(at.via !== undefined && { via: at.via }) },
		)
	);
}

type ViewDoc = Pick<
	BlueprintDoc,
	| "forms"
	| "fields"
	| "fieldOrder"
	| "formOrder"
	| "modules"
	| "caseTypes"
	| "fieldParent"
>;

const NO_VIEWS: readonly FieldCaseWriteView[] = [];

/**
 * Every write of `fieldUuid`'s answer, in operation order, then slot order
 * (`name`, `owner`, then writes in array order).
 */
export function fieldCaseWriteViews(
	doc: ViewDoc,
	fieldUuid: Uuid,
): readonly FieldCaseWriteView[] {
	const formUuid = formOfField(doc, fieldUuid);
	if (formUuid === undefined) return NO_VIEWS;
	return formCaseWriteViews(doc, formUuid).get(fieldUuid) ?? NO_VIEWS;
}

/**
 * What a form's write views read: the form's slice, the case type of the
 * menu that lists it (the own arm's), and the case type catalog (a write
 * through a link). Nothing else of the document.
 */
export interface FormViewInputs {
	readonly slice: FormSlice;
	readonly ownCaseType: string | undefined;
	readonly caseTypes: BlueprintDoc["caseTypes"];
}

/** The inputs of `formUuid`'s views in `doc`, or `undefined` where `doc`
 *  holds no such form. */
export function formViewInputs(
	doc: Pick<
		BlueprintDoc,
		"forms" | "fields" | "fieldOrder" | "formOrder" | "modules" | "caseTypes"
	>,
	formUuid: Uuid,
): FormViewInputs | undefined {
	const slice = formSliceOf(doc, formUuid);
	if (slice === undefined) return undefined;
	const moduleUuid = firstModuleListingForm(doc.formOrder, formUuid);
	return {
		slice,
		ownCaseType:
			moduleUuid === undefined ? undefined : doc.modules[moduleUuid]?.caseType,
		caseTypes: doc.caseTypes,
	};
}

const NO_FORM_VIEWS: ReadonlyMap<Uuid, readonly FieldCaseWriteView[]> =
	new Map();

/** Every field's view in one form, keyed by the field's uuid: empty for a
 * form `doc` does not hold. */
export function formCaseWriteViews(
	doc: Pick<
		BlueprintDoc,
		"forms" | "fields" | "fieldOrder" | "formOrder" | "modules" | "caseTypes"
	>,
	formUuid: Uuid,
): ReadonlyMap<Uuid, readonly FieldCaseWriteView[]> {
	const inputs = formViewInputs(doc, formUuid);
	return inputs === undefined ? NO_FORM_VIEWS : viewsOf(inputs);
}

/** One answer per form slice and the two values beside it (`answers.ts`),
 * so a form an edit elsewhere left as it was keeps its views. */
export const viewsOf = partsAnswer(
	"form case write views",
	{ slice: true, ownCaseType: true, caseTypes: true },
	(inputs: FormViewInputs) =>
		deriveFormViews(
			inputs.slice,
			(operation) =>
				operation.action !== "own" ? operation.caseType : inputs.ownCaseType,
			inputs.caseTypes,
		),
);

/** The expression whose result a subsequent read of an untyped case
 * name, owner or ID receives. A trimmed sibling or a lookup by ID
 * supplies its own text instead. Update properties have their own writers. */
export function rawCaseFacetSlot(
	doc: BlueprintDoc,
	uuid: Uuid,
	source: CaseOperation,
	facet: FormCaseEffectRef["facet"],
): FormExpressionSlotRef | undefined {
	const member = { operationUuid: source.uuid };
	const base = { entity: "form" as const, uuid, member };
	// A root create casts its ID to text on form open. A repeated
	// create calculates the attribute in the row. A later change or
	// index that names that create reads the same attribute directly.
	const repeatedId = (opUuid: Uuid): FormExpressionSlotRef | undefined => {
		const form = doc.forms[uuid];
		const create =
			opUuid === source.uuid
				? source
				: form?.caseOperations?.find((row) => row.uuid === opUuid);
		if (
			create?.action !== "create" ||
			create.target.kind !== "new" ||
			!create.target.expr
		)
			return;
		if (!create.forEach) {
			if (
				!CASE_LOADING_FORM_TYPES.has(form.type) ||
				!caseOperationRunsPerSelectedCase(create)
			)
				return;
			const menu = firstOrderedModuleListingForm(doc, uuid);
			if (!menu || caseSelectionCardinality(doc.modules[menu]) !== "multiple")
				return;
		}
		return {
			...base,
			member: { operationUuid: opUuid },
			slot: "case_operation_target_expression",
		};
	};
	const scalar =
		source.placement?.kind === "save-to-case"
			? source.placement.createScalars
			: undefined;
	switch (facet.role) {
		case "case-id":
			if (source.action === "create") return repeatedId(source.uuid);
			if (source.target?.kind === "op") return repeatedId(source.target.opUuid);
			if (
				(source.action === "update" || source.action === "close") &&
				source.target.kind === "expression" &&
				source.placement?.kind === "save-to-case" &&
				source.placement.keepTargetId
			)
				return { ...base, slot: "case_operation_target_expression" };
			return;
		case "case-name":
			if (
				source.name &&
				!scalar?.nameFromTrimmedAnswer &&
				(scalar?.rawName || (source.action === "create" && source.keepNameText))
			)
				return { ...base, slot: "case_operation_name" };
			return;
		case "owner-id":
			if (source.owner && scalar?.rawOwner)
				return { ...base, slot: "case_operation_owner" };
			return;
		case "case-type":
			if (source.typeExpression)
				return { ...base, slot: "case_operation_type_expression" };
			return;
		case "worker-id":
			if (source.modifiedBy)
				return { ...base, slot: "case_operation_modified_by" };
			return;
		case "link": {
			const link = source.links?.find((row) => row.identifier === facet.name);
			if (link?.target?.kind === "op") return repeatedId(link.target.opUuid);
			if (link?.keepTargetId && link.target?.kind === "expression")
				return {
					...base,
					slot: "case_operation_link_target_expression",
					member: { ...member, identifier: facet.name },
				};
		}
	}
}

/** The field a value saves as it is, and whether it saves the file's link. */
export function caseWriteValueField(
	value: Expression | undefined,
): { readonly field: Uuid; readonly link: boolean } | undefined {
	if (value?.kind !== "term") return undefined;
	const term = value.term;
	if (term.kind === "capture-link") return { field: term.field, link: true };
	if (
		term.kind === "field" &&
		term.filters === undefined &&
		term.role === undefined
	)
		return { field: term.uuid, link: false };
	return undefined;
}

/** A case write can save a capture link directly or copy its calculated
 * Hidden Value. A chain of bare Hidden Value reads keeps the same link. */
export function captureLinkSavedBy(
	doc: Pick<BlueprintDoc, "fields">,
	value: Expression,
): Uuid | undefined {
	const seen = new Set<Uuid>();
	for (let source = caseWriteValueField(value); source; ) {
		if (source.link) return source.field;
		if (seen.has(source.field)) return;
		const field = doc.fields[source.field];
		if (field?.kind !== "hidden") return;
		seen.add(source.field);
		source = caseWriteValueField(field.calculate);
	}
}

/** A direct opening update that historically took the local calendar
 * day. An explicit date projection already carries this instruction. */
export function openingDayAnswer(
	write: CaseOperationWrite,
	answers: ReadonlySet<Uuid> | undefined,
): Extract<Expression, { kind: "term" }> | undefined {
	if (
		!answers?.size ||
		write.property !== CASE_OPENED_DAY_PROPERTY ||
		write.reservedName ||
		write.value.kind !== "term"
	)
		return;
	const answer = caseWriteValueField(write.value);
	if (answer && !answer.link && answers.has(answer.field)) return write.value;
}

/** Whether a Save to Case row applies the timestamp formatter. Only
 * the typed leaves change. A stored value can pass through as it is. */
export function savesFormattedInstant(
	write: CaseOperationWrite,
	calendarDay: Expression | undefined,
	destination: CasePropertyDataType | undefined,
	sourceType: ReturnType<typeof fieldValueType>,
): boolean {
	return (
		calendarDay === undefined &&
		!isSavedCaseMetadataWrite(write) &&
		!copiesRestoredCalendarDay(write.value) &&
		!write.untypedAnswer &&
		(destination === "datetime" ||
			(destination === "text" && sourceType === "datetime"))
	);
}

/** An untyped HQ action leaf reads this datetime question directly and
 * keeps its calendar day. An authored expression can name the same
 * projection explicitly without requiring a generated question. */
export function caseWriteCalendarDayRead(
	doc: Pick<BlueprintDoc, "fields">,
	value: Expression,
): Extract<Expression, { kind: "term" }> | undefined {
	if (value.kind !== "date-coerce" || value.value.kind !== "term") return;
	const source = caseWriteValueField(value.value);
	const field = source && !source.link ? doc.fields[source.field] : undefined;
	if (
		field?.kind === "datetime" ||
		(field?.kind === "hidden" &&
			(field.answerType === "datetime" ||
				(field.calculate !== undefined && isClockKeepingDate(field.calculate))))
	)
		return value.value;
}

/** A Case Management name sourced from the calendar day of a Date and time answer. */
export function caseNameCalendarDayRead(
	doc: Pick<BlueprintDoc, "fields">,
	value: Expression | undefined,
): Extract<Expression, { kind: "term" }> | undefined {
	if (value?.kind !== "format-date" || value.pattern !== "%Y-%m-%d") return;
	return caseWriteCalendarDayRead(doc, value.date);
}

/** A Basic update compares the source question before storing the submitted
 * text. An unplaced update also needs usesBasicOwnSlot. */
export function basicOwnUpdate(
	form: FormType,
	operation: CaseOperation,
): boolean {
	return (
		(form === "registration" || form === "followup" || form === "close") &&
		operation.action === "own" &&
		(operation.placement === undefined ||
			(operation.placement.kind === "basic" &&
				operation.placement.slot === "own"))
	);
}

/** The questions and physical property types a worker saves through this
 * entry. The editor keeps one set of definitions on the parent. */
export function entryCaseWriteViews(doc: BlueprintDoc, entryUuid: Uuid) {
	const parent = doc.forms[entryUuid]?.shadowOf?.form;
	if (parent === undefined) return formCaseWriteViews(doc, entryUuid);
	const slice = formSliceOf(doc, parent);
	return slice === undefined
		? new Map<Uuid, FieldCaseWriteView[]>()
		: deriveFormViews(
				slice,
				(op) => entryOperationCaseType(doc, entryUuid, op),
				doc.caseTypes,
			);
}

/** The views of the slice's form, each operation's case type read by
 *  `typeOfOperation`. */
function deriveFormViews(
	slice: FormSlice,
	typeOfOperation: (operation: CaseOperation) => string | undefined,
	caseTypes: BlueprintDoc["caseTypes"],
): ReadonlyMap<Uuid, readonly FieldCaseWriteView[]> {
	const views = new Map<Uuid, FieldCaseWriteView[]>();
	const { form, formUuid } = slice;
	const ownUuid = form.caseOperations?.find(
		(operation) => operation.action === "own",
	)?.uuid;
	const add = (view: FieldCaseWriteView, field: Uuid): void => {
		const existing = views.get(field);
		if (existing === undefined) views.set(field, [view]);
		else existing.push(view);
	};
	for (const operation of form.caseOperations ?? []) {
		const operationType = operation.retype ?? typeOfOperation(operation);
		if (operationType === undefined) continue;
		const destination = operationDestination(operation, form.type, ownUuid);
		const basic = basicOwnUpdate(form.type, operation);
		const scalarOf = (field: Uuid) => {
			const basicScalar = basicScalarAnswer(slice.fields[field]?.kind);
			return basicScalar && { basicScalar };
		};
		const slotView = (
			slot: "name" | "owner",
			value: Expression | undefined,
		): void => {
			const day =
				slot === "name" ? caseNameCalendarDayRead(slice, value) : undefined;
			const read = caseWriteValueField(day ?? value);
			if (read === undefined) return;
			add(
				{
					formUuid,
					operationUuid: operation.uuid,
					slot,
					caseType: operationType,
					property: slot === "name" ? "case_name" : "owner_id",
					onlyIfChanged:
						(slot === "name"
							? operation.nameOnlyIfChanged
							: operation.ownerOnlyIfChanged) === true,
					link: read.link,
					// A registration updates the external ID with the same
					// action, but creates the case with its own name and owner.
					...(basic && form.type !== "registration" && scalarOf(read.field)),
					...(day !== undefined && { calendarDay: true }),
					destination,
				},
				read.field,
			);
		};
		slotView("name", operation.name);
		slotView("owner", operation.owner);
		for (const write of operation.writes ?? []) {
			const day = caseWriteCalendarDayRead(slice, write.value);
			const read = caseWriteValueField(day ?? write.value);
			if (read === undefined) continue;
			const key = caseWriteKeyOf(write);
			let caseType = operationType;
			if (key.via !== undefined && !write.fromLinkedRecord) {
				const reached = resolveRelationDestination(
					{ kind: "ancestor", via: key.via },
					operationType,
					caseTypes ?? [],
				);
				// A `via` the catalog does not resolve saves nowhere the
				// validator admits (`CASE_WRITE_VIA_INVALID`, reason
				// `unresolved`), so no view names a case type for it.
				if (!reached.ok) continue;
				caseType = reached.caseType;
			}
			add(
				{
					formUuid,
					operationUuid: operation.uuid,
					slot: "write",
					caseType,
					property: write.property,
					...(write.fromLinkedRecord && { fromLinkedRecord: true }),
					...(key.via === undefined ? {} : { via: key.via }),
					onlyIfChanged: write.onlyIfChanged === true,
					link: read.link,
					...(basic &&
						key.via === undefined &&
						isWritableStandardCaseProperty(write.property) &&
						scalarOf(read.field)),
					...(day !== undefined && { calendarDay: true }),
					...(write.untypedAnswer && { untypedAnswer: true }),
					...(isSavedCaseMetadataWrite(write) && { savedMetadata: true }),
					destination: key.via === undefined ? destination : "ancestor",
				},
				read.field,
			);
		}
	}
	return views;
}

/** Where `operation`'s own case sits relative to the form. */
function operationDestination(
	operation: CaseOperation,
	formType: FormType,
	ownUuid: Uuid | undefined,
): FieldCaseWriteDestination {
	if (operation.action === "own") return "own";
	if (operation.target.kind === "worker-record") return "worker-record";
	if (operation.action !== "create") return "other";
	const links = operation.links ?? [];
	const link = links[0];
	if (links.length !== 1 || link === undefined || link.identifier !== "parent")
		return "other";
	const toOwnCase =
		link.target?.kind === "session"
			? formType === "followup" || formType === "close"
			: link.target?.kind === "op" &&
				ownUuid !== undefined &&
				link.target.opUuid === ownUuid;
	return toOwnCase ? "child" : "other";
}
