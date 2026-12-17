/**
 * Which writes of a case change keep the reading's mark
 * (`CaseOperationWrite.reservedName`): the one rule the reader settles a
 * reading by and the reducer settles every batch by, so a document never
 * holds a mark the reading of its own publish would not.
 */
import { documentAnswerBy } from "./answers";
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
	hiddenWriterVerdict,
	inferExpressionTypes,
} from "./expression/inference";
import {
	type CheckOutcome,
	checkExpression,
	STRUCTURAL_LOOKUP_CHECK_CODES,
	semanticCheckErrors,
} from "./expression/typeChecker";
import { type Expression, isExpression } from "./expression/types";
import { walkExpressionTerms } from "./expression/walk";
import {
	type CaseOperation,
	type CaseOperationWrite,
	type CaseWriteKey,
	caseWriteKeyOf,
	type Form,
	sameCaseWriteKey,
} from "./forms";
import { settledEditOf } from "./settled";
import {
	CASE_OPENED_DAY_PROPERTY,
	isHeldOnlyCaseWriteName,
	isStandardCaseListProperty,
} from "./standardCaseProperties";
import type { Uuid } from "./uuid";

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

function openingDayField(doc: BlueprintDoc, write: CaseOperationWrite) {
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
 * unsaved calculation cannot affect either. A generated node can stand
 * for another expression, so keep separate comparisons when we reach one.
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
			(write.reservedName === true) !== marked &&
			(openingDayField(doc, write)?.kind === "hidden") === hidden,
	);
	if (!candidates.length || (!hidden && candidates.length === 1))
		return candidates;
	const pending = new Set<Uuid>();
	const inputs = new Set<Uuid>();
	let generated = false;
	const visit = (value: Expression | undefined) => {
		if (!isExpression(value)) return;
		walkExpressionTerms(value, (term) => {
			if (term.kind === "form-node") generated = true;
			if (term.kind !== "field") return;
			inputs.add(term.uuid);
			pending.add(term.uuid);
		});
	};
	if (candidates.length > 1) {
		for (const write of candidates) {
			const source = openingDayField(doc, write);
			if (source?.kind !== "hidden") visit(write.value);
			else {
				// Its own write doesn't count. A second destination does.
				if (pending.has(source.uuid)) inputs.add(source.uuid);
				pending.add(source.uuid);
			}
		}
	}
	if (hidden)
		for (const write of writes)
			if (!isStandardCaseListProperty(write.property)) visit(write.value);
	// A Set visits additions too, so chains and cycles need one pass.
	for (const uuid of pending) {
		const field = doc.fields[uuid];
		if (field?.kind !== "hidden") continue;
		visit(field.calculate);
		visit(field.default_value);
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
	const field = openingDayField(doc, write);
	const given =
		field === undefined || field.kind === "hidden"
			? undefined
			: caseDataTypeForFieldKind(field.kind);
	if (given !== undefined && !declaredTypeHolds(given, "date")) return true;
	const sharedFacts =
		field?.kind === "hidden" ? undefined : (facts?.() ?? expressionFacts(doc));
	const candidateFor = (marked: boolean) => {
		if ((write.reservedName === true) === marked) return doc;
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
			judged === doc ? undefined : { facts: sharedFacts },
		);
		if (typeContext === undefined) return 0;
		const outcome = checkExpression(write.value, typeContext);
		if (
			lookupTables === undefined &&
			outcome.errors.some(({ code }) => STRUCTURAL_LOOKUP_CHECK_CODES.has(code))
		)
			return undefined;
		const fieldOwnsAssignment =
			given !== undefined ||
			(field?.kind === "hidden" &&
				!openingDayNeedsSlotCheck(judged, write.property, field.uuid));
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
	readonly held: boolean;
}

/**
 * The writes in `formUuid` whose mark differs from what they need
 * (`caseWriteNeedsMark`): a mark no verdict needs goes, and where
 * `mayMark` says a change's writes may take one (the reading of a Save to
 * Case block, never an editor), a write that needs it gains it. The reader
 * gives the reading's data table types (`lookupTables`), so its verdict is
 * exact; the reducer holds no Project's tables, so a write whose verdict
 * rests on a column type keeps the mark it has, which is never one the
 * commit gate needs and finds gone.
 */
export function caseWriteMarkFlips(
	doc: BlueprintDoc,
	formUuid: Uuid,
	mayMark: (operation: CaseOperation) => boolean,
	lookupTables?: LookupTypeIndex,
	original = doc,
): readonly CaseWriteMarkFlip[] {
	let facts: ExpressionFacts | undefined;
	const documentFacts = () => {
		facts ??= expressionFacts(doc);
		return facts;
	};
	const initial = original.forms[formUuid]?.caseOperations;
	return (doc.forms[formUuid]?.caseOperations ?? []).flatMap((operation, i) => {
		const marks = mayMark(operation);
		return (operation.writes ?? []).flatMap((write, j) => {
			// Trials change only marks. Compare with the original write,
			// including when a trial took away a mark it still needs.
			const marked = initial?.[i].writes?.[j].reservedName === true;
			if (!marked && !marks) return [];
			if (
				!marked &&
				!isHeldOnlyCaseWriteName(write.property) &&
				write.property !== CASE_OPENED_DAY_PROPERTY
			)
				return [];
			const held = caseWriteNeedsMark(
				doc,
				formUuid,
				operation,
				write,
				documentFacts,
				lookupTables,
			);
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
		readonly tables: LookupTypeIndex;
		readonly visit: () => void;
		readonly propose: (changes: MarkChanges) => BlueprintDoc;
	},
): MarkChanges | undefined {
	let current = doc;
	const seen = new Set<string>();
	let previous = "[]";
	for (;;) {
		const changes = new Map<Uuid, readonly CaseWriteMarkFlip[]>();
		let dependent = false;
		for (const uuid of forms) {
			options?.visit();
			const operations = current.forms[uuid]?.caseOperations;
			if (!operations?.length) continue;
			const flips = caseWriteMarkFlips(
				current,
				uuid,
				mayMark,
				options?.tables,
				doc,
			);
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
		current = options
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
	for (const flip of flips) {
		const write = operations
			?.find((operation) => operation.uuid === flip.operation)
			?.writes?.find((one) => sameCaseWriteKey(caseWriteKeyOf(one), flip.key));
		if (write === undefined) continue;
		if (flip.held) write.reservedName = true;
		else delete write.reservedName;
	}
}
