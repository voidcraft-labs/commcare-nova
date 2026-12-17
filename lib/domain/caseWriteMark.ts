/**
 * Which writes of a case change keep the reading's mark
 * (`CaseOperationWrite.reservedName`): the one rule the reader settles a
 * reading by and the reducer settles every batch by, so a document never
 * holds a mark the reading of its own publish would not.
 */
import { documentAnswerBy } from "./answers";
import type { BlueprintDoc } from "./blueprint";
import { declaredTypeHolds } from "./casePropertyTypes";
import { caseDataTypeForFieldKind, casePropertyIn } from "./caseTypes";
import { caseWriteValueField } from "./caseWriteViews";
import {
	connectCalculationSlot,
	type ExpressionFacts,
	expressionFacts,
	type LookupTypeIndex,
	slotContext,
} from "./expression/context";
import {
	directHiddenDayWriter,
	hiddenWriterVerdict,
	inferExpressionTypes,
	type OpeningDayPropertyWriter,
	openingCastFailures,
	openingDayAnswerFacts,
	openingDayPropertyWriters,
	repeatCountRead,
} from "./expression/inference";
import { isLookupTypeSnapshot } from "./expression/lookupTypes";
import {
	type CheckOutcome,
	checkExpression,
	STRUCTURAL_LOOKUP_CHECK_CODES,
	semanticCheckErrors,
} from "./expression/typeChecker";
import { type Expression, isExpression, type Term } from "./expression/types";
import { walkExpression, walkExpressionTerms } from "./expression/walk";
import type { HiddenField } from "./fields";
import { openingAssignmentPropertyType } from "./formOpeningAssignments";
import {
	type CaseOperation,
	type CaseOperationWrite,
	type CaseWriteKey,
	caseWriteIdOf,
	caseWriteKeyId,
	caseWriteKeyOf,
	type Form,
	sameCaseWriteKey,
} from "./forms";
import { lookupReadType } from "./lookupRead";
import { visitOpeningProperties } from "./openingDayProperties";
import {
	expressionSlotKey,
	expressionSlotValue,
	expressionSlotValues,
} from "./referenceSlots";
import { settledEditOf } from "./settled";
import {
	CASE_OPENED_DAY_PROPERTY,
	isHeldOnlyCaseWriteName,
	isStandardCaseListProperty,
} from "./standardCaseProperties";
import type { Uuid } from "./uuid";

/** Follow the same generated calculations as the expression checker.
 * A delivery can have several independent expressions on one activity,
 * so its field identity alone cannot name the answer being read. */
function generatedInput(fields: BlueprintDoc["fields"], term: Term) {
	const count = repeatCountRead(term);
	if (count) {
		const repeat = fields[count];
		if (
			repeat?.kind === "repeat" &&
			repeat.repeat_mode === "count_bound" &&
			isExpression(repeat.repeat_count)
		)
			return { uuid: count, key: count, value: repeat.repeat_count };
	}
	if (term.kind !== "form-node") return;
	const slot = connectCalculationSlot(term.node);
	if (!slot || fields[slot.uuid]?.kind !== "connect_activity") return;
	const value = expressionSlotValue({ fields, forms: {}, modules: {} }, slot);
	if (isExpression(value))
		return { uuid: slot.uuid, key: expressionSlotKey(slot), value };
}

/** A single expression and the answers it reads. */
export function visitOpeningInputs(
	fields: BlueprintDoc["fields"],
	value: Expression,
	tables: LookupTypeIndex | undefined,
	input: (uuid: Uuid, generated?: ReturnType<typeof generatedInput>) => void,
) {
	let readsTable = false;
	let incomplete = false;
	let readsProperty = false;
	walkExpression(value, {
		visitExpression(node) {
			if (node.kind !== "table-lookup" && node.kind !== "table-rows") return;
			readsTable = true;
			const columns = tables?.get(node.tableId);
			if (
				!columns ||
				(node.kind === "table-lookup" &&
					lookupReadType(columns, node.resultColumnId) === undefined)
			)
				incomplete = true;
		},
		visitTerm(term) {
			if (term.kind === "form-case" || term.kind === "prop")
				readsProperty = true;
			if (
				term.kind === "table-column" &&
				lookupReadType(tables?.get(term.tableId), term.columnId) === undefined
			)
				incomplete = true;
			const generated = generatedInput(fields, term);
			if (generated) input(generated.uuid, generated);
			if (term.kind === "field" && term.role === undefined) input(term.uuid);
		},
	});
	return { readsTable, incomplete, readsProperty };
}

/** Follow the actual input of the update, including copies and starting
 * answers. A condition on the update itself does not supply its value.
 * Visit each field once even on an unfinished edit containing a cycle. */
export function openingDayInputs(
	doc: Pick<BlueprintDoc, "fields">,
	value: Expression,
	tables?: LookupTypeIndex,
	observePropertyReads?: (value: Expression) => void,
) {
	const seen = new Set<Uuid>();
	const counts = new Map<Uuid, Expression>();
	const connect = new Map<string, Expression>();
	const sources: Pick<
		HiddenField,
		"uuid" | "calculate" | "default_value" | "answerType"
	>[] = [];
	const pending = [value];
	let readsTable = false;
	let indirect = false;
	let incomplete = false;
	const input = (uuid: Uuid, generated?: ReturnType<typeof generatedInput>) => {
		if (generated) {
			if (generated.key === uuid) {
				if (counts.has(uuid)) return;
				counts.set(uuid, generated.value);
			} else {
				if (connect.has(generated.key)) return;
				connect.set(generated.key, generated.value);
			}
			pending.push(generated.value);
			return;
		}
		if (seen.has(uuid)) return;
		seen.add(uuid);
		const field = doc.fields[uuid];
		if (!field) return;
		if ("default_value" in field && isExpression(field.default_value))
			pending.push(field.default_value);
		if (field.kind !== "hidden") return;
		const { calculate, default_value, answerType } = field;
		sources.push({ uuid, calculate, default_value, answerType });
		if (isExpression(calculate)) pending.push(calculate);
	};
	for (const [index, expression] of pending.entries()) {
		const read = visitOpeningInputs(doc.fields, expression, tables, input);
		if (read.readsProperty) observePropertyReads?.(expression);
		readsTable ||= read.readsTable;
		indirect ||= index > 0 && read.readsTable;
		incomplete ||= read.incomplete;
	}
	return {
		readsTable,
		indirect,
		incomplete,
		sources,
		fields: seen,
		counts,
		connect,
	};
}

/** Forms share a property's writers. An unchanged writer can become
 * invalid when its declaration changes. Include that type in the assignment
 * guard without depending on labels or unrelated catalog entries. */
export function openingPropertyKey(
	doc: BlueprintDoc,
	caseType: string,
	property: string,
) {
	return JSON.stringify([
		"case",
		caseType,
		property,
		casePropertyIn(doc.caseTypes, caseType, property)?.data_type,
	]);
}

/** A declaration decides how a property reads even if the value a form
 * saves there no longer fits. Check that value against its own slot with
 * the same Project answers as the opening day. A Basic update that saves
 * the calendar part of a clock still writes a day. */
function incompatibleWriter(
	doc: BlueprintDoc,
	writer: OpeningDayPropertyWriter,
	tables: LookupTypeIndex,
	facts: ExpressionFacts,
) {
	const { form, entry, operation, property, via, caseType, value } = writer;
	const read = caseWriteValueField(value);
	if (
		read &&
		!read.link &&
		doc.fields[read.field]?.kind === "hidden" &&
		casePropertyIn(doc.caseTypes, caseType, property)?.data_type === "date"
	) {
		const outputs = facts.submittedOutputs?.get(read.field);
		if (
			outputs &&
			directHiddenDayWriter(
				doc,
				{
					form,
					field: read.field,
					caseType,
					property,
					holdsCalendarValues: outputs.every(
						(output) => output.blank || output.held === "date",
					),
				},
				operation,
			)
		)
			return false;
	}
	const slot = slotContext(
		doc,
		{
			entity: "form",
			uuid: form,
			slot: "case_operation_write_value",
			member: { operationUuid: operation, property, ...(via && { via }) },
		},
		tables,
		{ facts, ...(entry !== form && { sharedEntryUuid: entry }) },
	);
	return (
		slot !== undefined &&
		semanticCheckErrors(checkExpression(value, slot)).some(
			(error) => error.code === "expected-value",
		)
	);
}

/** Propagate table reads and unknown types once along each dependency.
 * Forms share ordinary properties even when their fields never reference
 * one another. Do not infer the producers of a case property for a graph
 * that has no property reads. */
function deriveTableInputs(
	doc: BlueprintDoc,
	tables: LookupTypeIndex | undefined,
	withProperties: boolean,
	before?: LookupTypeIndex,
) {
	const { fields } = doc;
	const readers = new Map<string, string[]>();
	const readsTable = new Set<string>();
	const incomplete = new Set<string>();
	const edge = (source: string, target: string) => {
		const list = readers.get(source) ?? [];
		list.push(target);
		readers.set(source, list);
	};
	const propertyEdge = (caseType: string, property: string, target: string) => {
		withProperties = true;
		edge(openingPropertyKey(doc, caseType, property), target);
	};
	const inspect = (key: string, value: Expression | undefined) => {
		if (!isExpression(value)) return;
		const read = visitOpeningInputs(fields, value, tables, (uuid, generated) =>
			edge(generated?.key ?? uuid, key),
		);
		if (read.readsProperty)
			visitOpeningProperties(doc, value, (type, property) =>
				propertyEdge(type, property, key),
			);
		if (read.readsTable) readsTable.add(key);
		if (read.incomplete) incomplete.add(key);
	};
	for (const field of Object.values(fields)) {
		if ("default_value" in field) inspect(field.uuid, field.default_value);
		if (field.kind === "hidden") inspect(field.uuid, field.calculate);
		else if (field.kind === "repeat" && field.repeat_mode === "count_bound")
			inspect(field.uuid, field.repeat_count);
		else if (field.kind === "connect_activity") {
			const slots = expressionSlotValues(
				{ fields, forms: {}, modules: {} },
				{ entity: "field", uuid: field.uuid },
			);
			for (const { ref, expression } of slots)
				inspect(expressionSlotKey(ref), expression);
		}
	}
	for (const form of Object.values(doc.forms))
		for (const load of form.openingAssignments ?? []) {
			const type = openingAssignmentPropertyType(doc, form.uuid, load);
			if (type !== undefined) propertyEdge(type, load.property, load.field);
		}
	const declared = new Map<string, OpeningDayPropertyWriter>();
	if (withProperties) {
		for (const writer of openingDayPropertyWriters(doc)) {
			const target = openingPropertyKey(doc, writer.caseType, writer.property);
			if (
				tables &&
				casePropertyIn(doc.caseTypes, writer.caseType, writer.property)
					?.data_type !== undefined
			) {
				// Only judge writers reached by a table. A peer can supply
				// the same property without reading any columns at all.
				const key = JSON.stringify(["writer", declared.size]);
				declared.set(key, writer);
				edge(key, target);
				inspect(key, writer.value);
			} else inspect(target, writer.value);
		}
	}
	// A Set's iterator sees additions. A cycle cannot add the same key twice.
	const propagate = (affected: Set<string>) => {
		for (const key of affected)
			for (const reader of readers.get(key) ?? []) affected.add(reader);
	};
	propagate(readsTable);
	propagate(incomplete);
	const incompatible = new Set<string>();
	if (tables && readsTable.size) {
		const facts = openingDayLookupFacts(doc, tables);
		const prior = before && openingDayLookupFacts(doc, before);
		// Compare each source before propagating. A historical problem
		// elsewhere on the same property must never hide a new one.
		for (const [source, field] of openingCastFailures(facts, prior)) {
			if (
				readsTable.has(field) &&
				!incomplete.has(field) &&
				!prior?.invalidStartingCasts.has(source)
			)
				incompatible.add(field);
		}
		for (const [key, writer] of declared) {
			if (!readsTable.has(key) || incomplete.has(key)) continue;
			if (
				incompatibleWriter(doc, writer, tables, facts) &&
				!(before && prior && incompatibleWriter(doc, writer, before, prior))
			)
				incompatible.add(key);
		}
	}
	propagate(incompatible);
	return { readsTable, incomplete, incompatible };
}

const tableInputs = documentAnswerBy(
	"opening day table inputs",
	(
		tables: LookupTypeIndex | undefined,
		withProperties: boolean,
		before?: LookupTypeIndex,
	) => [tables, withProperties, before],
	deriveTableInputs,
);

function tableReads(
	doc: BlueprintDoc,
	value: Expression,
	tables?: LookupTypeIndex,
	before?: LookupTypeIndex,
) {
	const sources: string[] = [];
	const direct = visitOpeningInputs(
		doc.fields,
		value,
		tables,
		(uuid, generated) => {
			sources.push(generated?.key ?? uuid);
		},
	);
	if (direct.readsProperty)
		visitOpeningProperties(doc, value, (type, property) =>
			sources.push(openingPropertyKey(doc, type, property)),
		);
	if (!sources.length)
		return { ...direct, indirect: false, incompatible: false };
	const inputs =
		(tables && !isLookupTypeSnapshot(tables)) ||
		(before && !isLookupTypeSnapshot(before))
			? deriveTableInputs(doc, tables, direct.readsProperty, before)
			: tableInputs(doc, tables, direct.readsProperty, before);
	const indirect = sources.some((source) => inputs.readsTable.has(source));
	return {
		readsTable: direct.readsTable || indirect,
		indirect,
		incompatible: sources.some((source) => inputs.incompatible.has(source)),
		incomplete:
			direct.incomplete ||
			sources.some((source) => inputs.incomplete.has(source)),
	};
}

/** A held opening date can keep its own submitted text. It cannot
 * exempt a separate declared property or a starting answer from its
 * type. On hand-back, report only sources the change would break. */
export function openingDayHasInvalidSource(
	doc: BlueprintDoc,
	value: Expression,
	tables: LookupTypeIndex,
	before?: LookupTypeIndex,
) {
	return tableReads(doc, value, tables, before).incompatible;
}

/** Whether an answer supplying the write reads a table. */
export function openingDayDependsOnTable(doc: BlueprintDoc, value: Expression) {
	return tableReads(doc, value).indirect;
}

/** Whether the write reads a table itself or through an answer. */
export function openingDayReadsTable(doc: BlueprintDoc, value: Expression) {
	return tableReads(doc, value).readsTable;
}

function lookupFacts(doc: BlueprintDoc, tables: LookupTypeIndex) {
	return { ...expressionFacts(doc), ...openingDayAnswerFacts(doc, tables) };
}

const savedLookupFacts = documentAnswerBy(
	"opening day lookup facts",
	(tables: LookupTypeIndex) => tables,
	lookupFacts,
);

/** The field's own writer rule only knows the document. Where a Hidden
 * Value needs a Project column, judge the submitted answer at the write. */
export function openingDayLookupFacts(
	doc: BlueprintDoc,
	tables: LookupTypeIndex,
) {
	return isLookupTypeSnapshot(tables)
		? savedLookupFacts(doc, tables)
		: lookupFacts(doc, tables);
}

/** A Hidden Value's field rule judges only its first destination. A
 * second opening update checks its own assignment unless it saves the
 * same intact instant that the first destination already checked. */
export function openingDayNeedsSlotCheck(
	doc: BlueprintDoc,
	property: string | undefined,
	field: Uuid,
): boolean {
	if (
		property !== CASE_OPENED_DAY_PROPERTY ||
		doc.fields[field]?.kind !== "hidden"
	)
		return false;
	const facts = inferExpressionTypes(doc);
	const writer = facts.hiddenOpinions.get(field);
	if (writer?.property === CASE_OPENED_DAY_PROPERTY) return false;
	// A second direct save of the same instant uses the same formatter.
	// A clock that has already been lost cannot supply an instant.
	return writer?.opinion !== "datetime" || facts.clockLost.has(field);
}

/**
 * The type errors a slot's check gives. Whether a field's answer fits the
 * property it saves to is the field's own rule
 * (`FIELD_KIND_PROPERTY_TYPE_MISMATCH`, `FIELD_KIND_WRITERS_DISAGREE`,
 * `HIDDEN_VALUE_WRITER_TYPE_MISMATCH`), which names the field; the same
 * refusal is not said again at the operation that saves it.
 */
export function slotTypeErrors(
	result: CheckOutcome,
	fieldOwnsAssignment: boolean | undefined,
): ReturnType<typeof semanticCheckErrors> {
	return semanticCheckErrors(result).filter(
		(error) =>
			!(
				fieldOwnsAssignment === true &&
				error.code === "expected-value" &&
				error.path.length === 0 &&
				(error.reason === undefined || error.reason === "clock-lost")
			),
	);
}

export function openingDayField(doc: BlueprintDoc, write: CaseOperationWrite) {
	const read = caseWriteValueField(write.value);
	return read === undefined || read.link ? undefined : doc.fields[read.field];
}

/**
 * Compare independent writes on one settled document. The opening day is
 * standard metadata: a reader of the case always sees an instant, whatever
 * these writes supply. But a direct Hidden Value may change its bind when
 * this becomes (or stops being) its first destination. That change can reach
 * another form through an ordinary property the form also writes.
 *
 * Trace back from those property writes and from other opening writes
 * being compared. An answer used only by a display condition or by an
 * unsaved calculation cannot affect either. Follow generated Connect
 * values and repeat counts. Other generated nodes can stand for another
 * expression, so keep separate comparisons when we reach one.
 * Other values keep the original facts and need only the opposite slot.
 */
function independentWrites(
	doc: BlueprintDoc,
	form: Form,
	marked: boolean,
	hidden: boolean,
): readonly CaseOperationWrite[] {
	const writes = (form.caseOperations ?? []).flatMap((op) => op.writes ?? []);
	const candidates = writes.filter(
		(write) =>
			write.property === CASE_OPENED_DAY_PROPERTY &&
			(write.reservedName !== undefined) !== marked &&
			(openingDayField(doc, write)?.kind === "hidden") === hidden,
	);
	if (!candidates.length || (!hidden && candidates.length === 1))
		return candidates;
	const pending = new Map<string, Expression | undefined>();
	const inputs = new Set<Uuid>();
	let generated = false;
	const visit = (value: Expression | undefined) => {
		if (!isExpression(value)) return;
		walkExpressionTerms(value, (term) => {
			if (term.kind === "form-node") {
				const source = generatedInput(doc.fields, term);
				if (source) pending.set(source.key, source.value);
				else generated = true;
			}
			if (term.kind !== "field" || doc.fields[term.uuid]?.kind !== "hidden")
				return;
			inputs.add(term.uuid);
			pending.set(term.uuid, undefined);
		});
	};
	if (candidates.length > 1) {
		for (const write of candidates) {
			const source = openingDayField(doc, write);
			if (source?.kind !== "hidden") visit(write.value);
			else {
				// Its own write doesn't count. A second destination does.
				if (pending.has(source.uuid)) inputs.add(source.uuid);
				pending.set(source.uuid, undefined);
			}
		}
	}
	if (hidden)
		for (const write of writes)
			if (!isStandardCaseListProperty(write.property)) visit(write.value);
	// A Map visits additions too, so chains and cycles need one pass.
	for (const [uuid, calculation] of pending) {
		if (calculation) {
			visit(calculation);
			continue;
		}
		const field = doc.fields[uuid];
		if (field?.kind === "hidden") {
			visit(field.calculate);
			visit(field.default_value);
		}
	}
	if (generated) return [];
	if (!hidden) return candidates;
	return candidates.filter((write) => {
		const source = openingDayField(doc, write);
		return source !== undefined && !inputs.has(source.uuid);
	});
}

const independentOpeningDays = documentAnswerBy(
	"independent opening day comparisons",
	(marked: boolean, hidden: boolean) => [marked, hidden],
	(doc, marked, hidden) => {
		const members = new Set<CaseOperationWrite>();
		const judged = settledEditOf(doc, (draft) => {
			for (const form of Object.values(doc.forms)) {
				const writes = independentWrites(doc, form, marked, hidden);
				if (writes.length === 0) continue;
				for (const write of writes) members.add(write);
				form.caseOperations?.forEach((operation, i) => {
					operation.writes?.forEach((write, j) => {
						if (!members.has(write)) return;
						const one = draft.forms[form.uuid]?.caseOperations?.[i].writes?.[j];
						if (!one) return;
						if (marked) one.reservedName = true;
						else delete one.reservedName;
					});
				});
			}
		});
		return { members, judged };
	},
);

/** Only reduction of a recorded edit can use the old assignment rule.
 * A reader or a new commit always checks each destination. */
type ReplayHiddenAssignment = (
	form: Uuid,
	operation: Uuid,
	write: CaseOperationWrite,
) => boolean;

/**
 * Whether the reading of a Save to Case block holds its write of the
 * recorded opening day only by marking it (`CaseOperationWrite.reservedName`):
 * unmarked, the write would be refused, either because its question's kind
 * gives no day (`validator/rules/fieldKindMatchesPropertyType.ts`) or
 * because its value is no day where the marked slot takes a submitted scalar
 * (`expression/context.ts::slotContext`, `savedMetadata`). A case change of
 * Nova's own saves a day there, so a write Nova's emission prints reads back
 * unmarked, and the mark stands exactly where CommCare HQ's form builder
 * saved what Nova's own authoring doesn't. Only a direct Hidden Value can
 * change which property it types when a mark changes. Check such a writer
 * on the unmarked candidate, including the field's own assignment verdict.
 *
 * A data table's column types are the Project's, not the document's. Given
 * them (`lookupTables`), the verdict is exact. Without them, a value whose
 * unmarked check reads a table it can't type gets `undefined`: the verdict
 * rests on a column type this judgment can't see.
 */
export function openingDayWriteNeedsMark(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	write: CaseOperationWrite,
	lookupTables?: LookupTypeIndex,
	facts?: () => ExpressionFacts,
	replayHidden?: ReplayHiddenAssignment,
): boolean | undefined {
	if (write.property !== CASE_OPENED_DAY_PROPERTY) return false;
	const field = openingDayField(doc, write);
	const given =
		field === undefined || field.kind === "hidden"
			? undefined
			: caseDataTypeForFieldKind(field.kind);
	if (given !== undefined && !declaredTypeHolds(given, "date")) return true;
	// Without a Project snapshot, an older batch judged the assignment
	// with the answer facts in its document. Preserve that implicit
	// result on replay. The commit gate defers these writes below.
	const inputs = lookupTables && tableReads(doc, write.value, lookupTables);
	if (inputs?.incomplete) return undefined;
	const sharedFacts =
		field?.kind === "hidden" || inputs?.indirect
			? undefined
			: (facts?.() ?? expressionFacts(doc));
	const candidateFor = (marked: boolean) => {
		if ((write.reservedName !== undefined) === marked) return doc;
		const shared = independentOpeningDays(
			doc,
			marked,
			field?.kind === "hidden",
		);
		if (shared.members.has(write)) return shared.judged;
		const key = caseWriteKeyOf(write);
		return settledEditOf(doc, (draft) => {
			for (const candidate of draft.forms[formUuid].caseOperations ?? []) {
				if (candidate.uuid !== operation.uuid) continue;
				for (const one of candidate.writes ?? []) {
					if (!sameCaseWriteKey(caseWriteKeyOf(one), key)) continue;
					if (marked) one.reservedName = true;
					else delete one.reservedName;
				}
			}
		});
	};
	const errors = (marked: boolean): number | undefined => {
		if (doc.forms[formUuid] === undefined) return 0;
		const judged = candidateFor(marked);
		if (
			!marked &&
			field?.kind === "hidden" &&
			hiddenWriterVerdict(judged, field.uuid)?.writer.property ===
				CASE_OPENED_DAY_PROPERTY
		)
			return 1;
		const answers =
			inputs?.indirect && lookupTables
				? openingDayLookupFacts(judged, lookupTables)
				: undefined;
		const typeContext = slotContext(
			judged,
			{
				entity: "form",
				uuid: formUuid,
				slot: "case_operation_write_value",
				member: {
					operationUuid: operation.uuid,
					property: write.property,
					...(write.via !== undefined && { via: write.via }),
				},
			},
			lookupTables,
			answers
				? { facts: answers }
				: judged === doc
					? undefined
					: { facts: sharedFacts },
		);
		if (typeContext === undefined) return 0;
		const outcome = checkExpression(write.value, typeContext);
		// An incomplete snapshot is no evidence that the value gives a day.
		// The structural gate reports the missing table or column itself.
		if (
			outcome.errors.some(({ code }) => STRUCTURAL_LOOKUP_CHECK_CODES.has(code))
		)
			return undefined;
		// The Project can supply a predicate without supplying the date.
		// Only a clock retained on every nonblank branch can keep using
		// the instant formatter. A Text column must still fit the day slot.
		const outputs =
			field?.kind === "hidden"
				? answers?.submittedOutputs?.get(field.uuid)
				: undefined;
		const keepsTime =
			outputs?.some((output) => !output.blank) &&
			outputs.every(
				(output) =>
					output.blank || (output.type === "datetime" && !output.clockLost),
			);
		// Older saves delegated every direct Hidden Value to the field
		// rule, even though it judged only the first property. Preserve
		// that implicit clear when a later destination is the opening day.
		const fieldOwnsAssignment =
			given !== undefined ||
			(field?.kind === "hidden" &&
				(!answers || !!keepsTime) &&
				(!openingDayNeedsSlotCheck(judged, write.property, field.uuid) ||
					replayHidden?.(formUuid, operation.uuid, write)));
		return slotTypeErrors(outcome, fieldOwnsAssignment).length;
	};
	const unmarked = errors(false);
	if (unmarked === undefined) return undefined;
	return unmarked > 0 && unmarked > (errors(true) ?? 0);
}

/**
 * Whether `write` would be refused without the reading's mark, so the mark
 * is what holds it: every write of a name CommCare keeps for a case's own
 * information (`isHeldOnlyCaseWriteName`), which no editor may add, and a
 * write of the recorded opening day where `openingDayWriteNeedsMark` says
 * so. A mark anywhere else changes no verdict. `undefined` where the verdict
 * rests on a data table's column types and `lookupTables` doesn't give them.
 */
export function caseWriteNeedsMark(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	write: CaseOperationWrite,
	facts: () => ExpressionFacts,
	lookupTables?: LookupTypeIndex,
	replayHidden?: ReplayHiddenAssignment,
): boolean | undefined {
	if (isHeldOnlyCaseWriteName(write.property)) return true;
	if (write.property !== CASE_OPENED_DAY_PROPERTY) return false;
	return openingDayWriteNeedsMark(
		doc,
		formUuid,
		operation,
		write,
		lookupTables,
		facts,
		replayHidden,
	);
}

/** One write whose mark a settle changes: `held` is the mark it keeps. */
export interface CaseWriteMarkFlip {
	readonly operation: Uuid;
	readonly key: CaseWriteKey;
	readonly held: boolean | "lookup";
}

type MarkTables = LookupTypeIndex | "preserveLookupMarks";

/**
 * The writes in `formUuid` whose mark differs from what they need
 * (`caseWriteNeedsMark`): a mark no verdict needs goes, and where
 * `mayMark` says a change's writes may take one (the reading of a Save to
 * Case block, never an editor), a write that needs it gains it. The reader
 * gives the reading's data table types (`tables`), so its verdict is
 * exact. The reducer reproduces historical implicit clears. The gate
 * finishes Project-dependent writes with the commit's column types.
 */
export function caseWriteMarkFlips(
	doc: BlueprintDoc,
	formUuid: Uuid,
	mayMark: (operation: CaseOperation) => boolean,
	tables?: MarkTables,
	original = doc,
	replayHidden?: ReplayHiddenAssignment,
): readonly CaseWriteMarkFlip[] {
	const lookupTables = tables === "preserveLookupMarks" ? undefined : tables;
	let facts: ExpressionFacts | undefined;
	const documentFacts = () => {
		facts ??= expressionFacts(doc);
		return facts;
	};
	const initial = original.forms[formUuid]?.caseOperations;
	return (doc.forms[formUuid]?.caseOperations ?? []).flatMap((operation, i) => {
		const marks = mayMark(operation);
		return (operation.writes ?? []).flatMap<CaseWriteMarkFlip>((write, j) => {
			// Trials change only marks. Compare with the original write,
			// including when a trial took away a mark it still needs.
			const marked = initial?.[i].writes?.[j].reservedName ?? false;
			if (!marked && !marks) return [];
			const opening = write.property === CASE_OPENED_DAY_PROPERTY;
			// A table decision cannot authorize any other reserved name.
			if (marked === "lookup" && !opening && !marks)
				return [
					{
						operation: operation.uuid,
						key: caseWriteKeyOf(write),
						held: false,
					},
				];
			if (!marked && !isHeldOnlyCaseWriteName(write.property) && !opening)
				return [];
			// Copy edits leave the source of a recorded lookup unchanged.
			// Still settle older true marks, even beside it in this block.
			if (tables === "preserveLookupMarks" && marked === "lookup" && !marks)
				return [];
			const indirect =
				opening &&
				(lookupTables !== undefined || marked === "lookup") &&
				tableReads(doc, write.value, lookupTables).indirect;
			// A recorded hold already carries the Project decision. A true
			// mark in an older save still follows the table-free rule below.
			if (indirect && !lookupTables && marked === "lookup") return [];
			const needed = caseWriteNeedsMark(
				doc,
				formUuid,
				operation,
				write,
				documentFacts,
				lookupTables,
				marked === true ? replayHidden : undefined,
			);
			const held = needed && indirect && lookupTables ? "lookup" : needed;
			return held === undefined || held === marked
				? []
				: [{ operation: operation.uuid, key: caseWriteKeyOf(write), held }];
		});
	});
}

type MarkChanges = ReadonlyMap<Uuid, readonly CaseWriteMarkFlip[]>;

/** A Hidden Value can save first to the opening day and then to another
 * property. Removing its mark can change the type of that property, hence
 * the verdict in another form. Recheck those proposals together before
 * committing a batch or comparing any block with its source. Each trial
 * starts at the original document, so an editor can only drop marks. */
export function caseWriteMarkPlan(
	doc: BlueprintDoc,
	forms: ReadonlySet<Uuid> | readonly Uuid[],
	mayMark: (operation: CaseOperation) => boolean,
	options?: {
		readonly tables?: MarkTables;
		readonly replayHidden?: ReplayHiddenAssignment;
		readonly visit?: () => void;
		readonly propose?: (changes: MarkChanges) => BlueprintDoc;
		/** Keep historical exceptions outside this edit fixed in every trial. */
		readonly include?: (form: Uuid, flip: CaseWriteMarkFlip) => boolean;
	},
): MarkChanges | undefined {
	let current = doc;
	const seen = new Set<string>();
	let previous = "[]";
	for (;;) {
		const changes = new Map<Uuid, readonly CaseWriteMarkFlip[]>();
		let dependent = false;
		for (const uuid of forms) {
			options?.visit?.();
			const operations = current.forms[uuid]?.caseOperations;
			if (!operations?.length) continue;
			const proposed = caseWriteMarkFlips(
				current,
				uuid,
				mayMark,
				options?.tables,
				doc,
				options?.replayHidden,
			);
			const include = options?.include;
			const flips = include
				? proposed.filter((flip) => include(uuid, flip))
				: proposed;
			if (!flips.length) continue;
			changes.set(uuid, flips);
			dependent ||= operations.some((operation) =>
				operation.writes?.some(
					(write) =>
						write.property === CASE_OPENED_DAY_PROPERTY &&
						openingDayField(current, write)?.kind === "hidden",
				),
			);
		}
		if (current === doc && !dependent) return changes;
		const state = JSON.stringify([...changes]);
		if (state === previous) return changes;
		if (seen.has(state)) return undefined;
		seen.add(previous);
		previous = state;
		current = options?.propose
			? options.propose(changes)
			: settledEditOf(doc, (draft) => {
					for (const [uuid, flips] of changes)
						applyCaseWriteMarkFlips(draft.forms[uuid].caseOperations, flips);
				});
	}
}

/** Give each write `flips` names, among `operations` (a draft's), the mark
 *  its flip keeps. */
export function applyCaseWriteMarkFlips(
	operations: readonly CaseOperation[] | undefined,
	flips: readonly CaseWriteMarkFlip[],
): void {
	if (!operations || flips.length === 0) return;
	const byOperation = new Map<Uuid, Map<string, CaseWriteMarkFlip>>();
	for (const flip of flips) {
		const changes =
			byOperation.get(flip.operation) ?? new Map<string, CaseWriteMarkFlip>();
		changes.set(caseWriteKeyId(flip.key), flip);
		byOperation.set(flip.operation, changes);
	}
	for (const operation of operations) {
		const changes = byOperation.get(operation.uuid);
		if (!changes) continue;
		for (const write of operation.writes ?? []) {
			const id = caseWriteIdOf(write);
			const flip = changes.get(id);
			if (!flip) continue;
			if (flip.held) write.reservedName = flip.held;
			else delete write.reservedName;
			changes.delete(id);
			if (!changes.size) break;
		}
		byOperation.delete(operation.uuid);
		if (!byOperation.size) break;
	}
}
