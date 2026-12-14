/**
 * Which writes of a case change keep the reading's mark
 * (`CaseOperationWrite.reservedName`): the one rule the reader settles a
 * reading by and the reducer settles every batch by, so a document never
 * holds a mark the reading of its own publish would not.
 */
import type { BlueprintDoc } from "./blueprint";
import { declaredTypeHolds } from "./casePropertyTypes";
import { caseDataTypeForFieldKind } from "./caseTypes";
import { caseWriteValueField } from "./caseWriteViews";
import {
	type ExpressionFacts,
	expressionFacts,
	type LookupTypeIndex,
	slotContext,
} from "./expression/context";
import {
	hiddenWriterVerdicts,
	inferExpressionTypes,
	openingDayAnswerFacts,
} from "./expression/inference";
import {
	type CheckOutcome,
	checkExpression,
	STRUCTURAL_LOOKUP_CHECK_CODES,
	semanticCheckErrors,
} from "./expression/typeChecker";
import { type Expression, isExpression } from "./expression/types";
import { walkExpression } from "./expression/walk";
import type { HiddenField } from "./fields";
import {
	type CaseOperation,
	type CaseOperationWrite,
	type CaseWriteKey,
	caseWriteKeyOf,
	sameCaseWriteKey,
} from "./forms";
import type { LookupTableId } from "./lookupIds";
import { lookupReadType } from "./lookupRead";
import {
	CASE_OPENED_DAY_PROPERTY,
	isHeldOnlyCaseWriteName,
} from "./standardCaseProperties";
import type { Uuid } from "./uuid";

/** Follow the actual input of the update, including copies and starting
 * answers. A condition on the update itself does not supply its value.
 * Visit each field once even on an unfinished edit containing a cycle. */
export function openingDayInputs(
	doc: BlueprintDoc,
	value: Expression,
	tables?: LookupTypeIndex,
	onTable?: (id: LookupTableId) => void,
) {
	const seen = new Set<Uuid>();
	const sources: Pick<
		HiddenField,
		"uuid" | "calculate" | "default_value" | "answerType"
	>[] = [];
	const pending = [value];
	let readsTable = false;
	let indirect = false;
	let incomplete = false;
	for (const expression of pending) {
		walkExpression(expression, {
			visitExpression(node) {
				if (node.kind !== "table-lookup" && node.kind !== "table-rows") return;
				onTable?.(node.tableId);
				readsTable = true;
				if (expression !== value) indirect = true;
				const columns = tables?.get(node.tableId);
				if (
					!columns ||
					(node.kind === "table-lookup" &&
						lookupReadType(columns, node.resultColumnId) === undefined)
				)
					incomplete = true;
			},
			visitTerm(term) {
				if (
					term.kind === "table-column" &&
					lookupReadType(tables?.get(term.tableId), term.columnId) === undefined
				)
					incomplete = true;
				if (
					term.kind !== "field" ||
					term.role !== undefined ||
					seen.has(term.uuid)
				)
					return;
				seen.add(term.uuid);
				const field = doc.fields[term.uuid];
				if (field?.kind !== "hidden") return;
				const { uuid, calculate, default_value, answerType } = field;
				sources.push({ uuid, calculate, default_value, answerType });
				if (isExpression(calculate)) pending.push(calculate);
				if (isExpression(default_value)) pending.push(default_value);
			},
		});
	}
	return { readsTable, indirect, incomplete, sources, fields: seen };
}

/** The field's own writer rule only knows the document. Where a Hidden
 * Value needs a Project column, judge the submitted answer at the write. */
export function openingDayLookupFacts(
	doc: BlueprintDoc,
	tables: LookupTypeIndex,
): ExpressionFacts {
	return { ...expressionFacts(doc), ...openingDayAnswerFacts(doc, tables) };
}

/** A Hidden Value's field rule judges only its first destination. When
 * that is another property, the opening-day slot must check its own
 * assignment, even though its whole value is a bare field read. */
export function openingDayNeedsSlotCheck(
	doc: BlueprintDoc,
	property: string | undefined,
	field: Uuid,
): boolean {
	return (
		property === CASE_OPENED_DAY_PROPERTY &&
		doc.fields[field]?.kind === "hidden" &&
		inferExpressionTypes(doc).hiddenOpinions.get(field)?.property !==
			CASE_OPENED_DAY_PROPERTY
	);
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
): boolean | undefined {
	if (write.property !== CASE_OPENED_DAY_PROPERTY) return false;
	const read = caseWriteValueField(write.value);
	const field =
		read === undefined || read.link ? undefined : doc.fields[read.field];
	const given =
		field === undefined || field.kind === "hidden"
			? undefined
			: caseDataTypeForFieldKind(field.kind);
	if (given !== undefined && !declaredTypeHolds(given, "date")) return true;
	// Without a Project snapshot, an older batch judged the assignment
	// with the answer facts in its document. Preserve that implicit
	// result on replay. The commit gate defers these writes below.
	const inputs =
		lookupTables && openingDayInputs(doc, write.value, lookupTables);
	if (inputs?.incomplete) return undefined;
	const sharedFacts =
		field?.kind === "hidden" || inputs?.indirect
			? undefined
			: (facts?.() ?? expressionFacts(doc));
	const errors = (marked: boolean): number | undefined => {
		const form = doc.forms[formUuid];
		if (form === undefined) return 0;
		const judged: BlueprintDoc = {
			...doc,
			forms: {
				...doc.forms,
				[formUuid]: {
					...form,
					caseOperations: (form.caseOperations ?? []).map((candidate) =>
						candidate.uuid !== operation.uuid
							? candidate
							: {
									...candidate,
									writes: (candidate.writes ?? []).map((one) => {
										if (
											!sameCaseWriteKey(
												caseWriteKeyOf(one),
												caseWriteKeyOf(write),
											)
										)
											return one;
										const { reservedName: _held, ...unmarked } = one;
										return marked
											? { ...unmarked, reservedName: true as const }
											: unmarked;
									}),
								},
					),
				},
			},
		};
		if (
			!marked &&
			field?.kind === "hidden" &&
			hiddenWriterVerdicts(judged).some(
				({ writer }) =>
					writer.field === field.uuid &&
					writer.property === CASE_OPENED_DAY_PROPERTY,
			)
		)
			return 1;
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
			lookupTables ?? new Map(),
			{
				facts:
					inputs?.indirect && lookupTables
						? openingDayLookupFacts(judged, lookupTables)
						: (sharedFacts ?? expressionFacts(judged)),
			},
		);
		if (typeContext === undefined) return 0;
		const outcome = checkExpression(write.value, typeContext);
		// An incomplete snapshot is no evidence that the value gives a day.
		// The structural gate reports the missing table or column itself.
		if (
			outcome.errors.some(({ code }) => STRUCTURAL_LOOKUP_CHECK_CODES.has(code))
		)
			return undefined;
		const fieldOwnsAssignment =
			given !== undefined ||
			(field?.kind === "hidden" &&
				!inputs?.indirect &&
				!openingDayNeedsSlotCheck(judged, write.property, field.uuid));
		return slotTypeErrors(outcome, fieldOwnsAssignment).length;
	};
	const unmarked = errors(false);
	if (unmarked === undefined) return undefined;
	return unmarked > (errors(true) ?? 0);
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
	);
}

/** One write whose mark a settle changes: `held` is the mark it keeps. */
export interface CaseWriteMarkFlip {
	readonly operation: Uuid;
	readonly key: CaseWriteKey;
	readonly held: boolean | "lookup";
}

/** The old reducer could clear a held opening day without consulting
 * the Project. Preparation remembers which old commands already do so.
 * Both preparation and replay apply exactly the same implicit changes. */
export type PendingCaseWrite = (
	form: Uuid,
	implicitClear?: CaseWriteMarkFlip,
) => void;

/**
 * The writes in `formUuid` whose mark differs from what they need
 * (`caseWriteNeedsMark`): a mark no verdict needs goes, and where
 * `mayMark` says a change's writes may take one (the reading of a Save to
 * Case block, never an editor), a write that needs it gains it. The reader
 * gives the reading's data table types (`lookupTables`), so its verdict is
 * exact. The reducer leaves a mark it cannot judge in place and tells
 * preparation which forms to finish with the commit's Project types.
 */
export function caseWriteMarkFlips(
	doc: BlueprintDoc,
	formUuid: Uuid,
	mayMark: (operation: CaseOperation) => boolean,
	lookupTables?: LookupTypeIndex,
	onUntyped?: PendingCaseWrite,
): readonly CaseWriteMarkFlip[] {
	let facts: ExpressionFacts | undefined;
	const documentFacts = () => {
		facts ??= expressionFacts(doc);
		return facts;
	};
	return (doc.forms[formUuid]?.caseOperations ?? []).flatMap((operation) => {
		const marks = mayMark(operation);
		return (operation.writes ?? []).flatMap((write) => {
			const marked = write.reservedName ?? false;
			if (!marked && !marks) return [];
			if (
				!marked &&
				!isHeldOnlyCaseWriteName(write.property) &&
				write.property !== CASE_OPENED_DAY_PROPERTY
			)
				return [];
			const indirect =
				write.property === CASE_OPENED_DAY_PROPERTY &&
				openingDayInputs(doc, write.value).indirect;
			// A recorded hold already carries the Project decision. A true
			// mark in an older save still follows the table-free rule below.
			if (indirect && !lookupTables && marked === "lookup") {
				onUntyped?.(formUuid);
				return [];
			}
			const needed = caseWriteNeedsMark(
				doc,
				formUuid,
				operation,
				write,
				documentFacts,
				lookupTables,
			);
			const held =
				needed && indirect && lookupTables ? ("lookup" as const) : needed;
			if (held === undefined || (indirect && !lookupTables))
				onUntyped?.(
					formUuid,
					marked && held === false
						? {
								operation: operation.uuid,
								key: caseWriteKeyOf(write),
								held: false,
							}
						: undefined,
				);
			return held === undefined || held === marked
				? []
				: [{ operation: operation.uuid, key: caseWriteKeyOf(write), held }];
		});
	});
}

/** Give each write `flips` names, among `operations` (a draft's), the mark
 *  its flip keeps. */
export function applyCaseWriteMarkFlips(
	operations: readonly CaseOperation[] | undefined,
	flips: readonly CaseWriteMarkFlip[],
): void {
	for (const flip of flips) {
		const write = operations
			?.find((operation) => operation.uuid === flip.operation)
			?.writes?.find((one) => sameCaseWriteKey(caseWriteKeyOf(one), flip.key));
		if (write === undefined) continue;
		if (flip.held) write.reservedName = flip.held;
		else delete write.reservedName;
	}
}
