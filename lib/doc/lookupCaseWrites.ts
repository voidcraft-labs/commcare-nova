import type { PreparedMutationCandidate } from "@/lib/doc/commitVerdicts";
import { deepEqual } from "@/lib/doc/deepEqual";
import {
	type LookupValidationContext,
	lookupTypeIndex,
} from "@/lib/doc/lookupReferences";
import {
	admitMutationBatch,
	concatAdmittedMutationBatches,
} from "@/lib/doc/mutationAdmission";
import type { AppliedBatch } from "@/lib/doc/mutations";
import {
	openingAssignment,
	openingAssignmentDigest,
	openingSourcesChanged,
	openingWriteId,
	openingWritesOf,
} from "@/lib/doc/openingDayAssignment";
import type { BlueprintDoc, Mutation, Uuid } from "@/lib/doc/types";
import {
	applyCaseWriteMarkFlips,
	type CaseWriteMarkFlip,
	caseWriteMarkFlips,
	caseWriteMarkPlan,
	openingDayDependsOnTable,
	openingDayHasInvalidSource,
	openingDayReadsTable,
	openingDayWriteNeedsMark,
} from "@/lib/domain/caseWriteMark";
import type { LookupTypeIndex } from "@/lib/domain/expression/context";
import { caseWriteKeyOf } from "@/lib/domain/forms";
import { settledEditOf } from "@/lib/domain/settled";

type Changes = ReadonlyMap<Uuid, readonly CaseWriteMarkFlip[]>;
export interface PendingCaseWrites {
	readonly before: BlueprintDoc;
	readonly forms: ReadonlySet<Uuid>;
	readonly implicit: Changes;
	/** Secondary destinations can need a correction without a Project. */
	readonly local: Changes;
}

/** A document-only reduction must reproduce historical saves. It may have
 * dropped a true mark on a Hidden Value without checking a second
 * destination or the column it reads. Only those keys can get it back. */
export function pendingLookupWrites(
	before: BlueprintDoc,
	applied: AppliedBatch,
): PendingCaseWrites | undefined {
	const { doc, implicitMarkDrops } = applied;
	if (before === doc) return;
	const forms = new Set<Uuid>();
	const implicit = new Map<Uuid, CaseWriteMarkFlip[]>();
	const local = new Map<Uuid, CaseWriteMarkFlip[]>();
	let needsTables = false;
	const edited = openingSourcesChanged(before, doc);
	for (const form of Object.values(doc.forms)) {
		const writes = openingWritesOf(form);
		if (!writes?.size) continue;
		const uuid = form.uuid;
		// An opening day that reads a case property can depend on another
		// form's table lookup. Reconsider all held days in the same trial.
		for (const drop of implicitMarkDrops?.get(uuid) ?? []) {
			const slot = writes.get(openingWriteId(drop.operation, drop.key));
			if (!slot || drop.held) continue;
			const restore = { ...drop, held: true } as const;
			if (openingDayDependsOnTable(doc, slot.write.value)) needsTables = true;
			else if (
				openingDayWriteNeedsMark(doc, uuid, slot.operation, slot.write)
			) {
				const corrections = local.get(uuid) ?? [];
				corrections.push(restore);
				local.set(uuid, corrections);
			}
			const entries = implicit.get(uuid) ?? [];
			entries.push(restore);
			implicit.set(uuid, entries);
			forms.add(uuid);
		}
		for (const { write } of writes.values()) {
			if (write.reservedName) {
				needsTables ||= openingDayReadsTable(doc, write.value);
				forms.add(uuid);
			} else if (edited && openingDayDependsOnTable(doc, write.value)) {
				needsTables = true;
				forms.add(uuid);
			}
		}
	}
	return needsTables || local.size
		? { before, forms, implicit, local }
		: undefined;
}

function applyMarks(doc: BlueprintDoc, changes: Changes) {
	if (changes.size === 0) return doc;
	return settledEditOf(doc, (draft) => {
		for (const [form, flips] of changes)
			applyCaseWriteMarkFlips(draft.forms[form]?.caseOperations, flips);
	});
}

function assignmentUnchanged(
	before: BlueprintDoc,
	after: BlueprintDoc,
	form: Uuid,
	flip: CaseWriteMarkFlip,
) {
	const { operation, key } = flip;
	return deepEqual(
		openingAssignment(before, form, operation, key),
		openingAssignment(after, form, operation, key),
	);
}

/** A rename of the app, or a condition on a write, leaves an older
 * redundant mark as it was. Exclude it from each proposal, so other
 * forms see its actual contribution to a shared property's type. */
function changedAssignments(
	before: BlueprintDoc,
	doc: BlueprintDoc,
	tables: LookupTypeIndex,
) {
	const prior = new Map<Uuid, Map<string, CaseWriteMarkFlip["held"]>>();
	const decisions = new Map<string, boolean>();
	return (form: Uuid, flip: CaseWriteMarkFlip) => {
		const id = openingWriteId(flip.operation, flip.key);
		const slot = openingWritesOf(doc.forms[form])?.get(id);
		if (!slot) return false;
		if (
			!slot.write.reservedName ||
			!openingDayReadsTable(doc, slot.write.value)
		)
			return true;
		const token = JSON.stringify([form, id, flip.held]);
		const known = decisions.get(token);
		if (known !== undefined) return known;
		let old = prior.get(form);
		if (!old) {
			old = new Map(
				caseWriteMarkFlips(before, form, () => false, tables).map(
					({ operation, key, held }) => [openingWriteId(operation, key), held],
				),
			);
			prior.set(form, old);
		}
		const changed =
			old.get(id) !== flip.held ||
			!assignmentUnchanged(before, doc, form, flip);
		decisions.set(token, changed);
		return changed;
	};
}

export interface OpeningDayIssue {
	readonly form?: Uuid;
	readonly operation?: Uuid;
	readonly reason: "opening-day-column" | "opening-day-cycle";
	readonly message: string;
}

/** Loading an older, unmarked Text assignment must not authorize a new
 * one in the same operation. Compare each assignment to its own source. */
function invalidOpening(
	pending: PendingCaseWrites,
	doc: BlueprintDoc,
	tables: LookupTypeIndex,
): OpeningDayIssue | undefined {
	const { before } = pending;
	for (const form of pending.forms) {
		const writes = openingWritesOf(doc.forms[form]);
		if (!writes) continue;
		for (const [id, { operation, write }] of writes) {
			if (!openingDayDependsOnTable(doc, write.value)) continue;
			const upstream = openingDayHasInvalidSource(doc, write.value, tables);
			if (
				!upstream &&
				(write.reservedName ||
					!openingDayWriteNeedsMark(doc, form, operation, write, tables))
			)
				continue;
			const prior = openingWritesOf(before.forms[form])?.get(id);
			if (
				prior &&
				(upstream
					? openingDayHasInvalidSource(before, prior.write.value, tables)
					: !prior.write.reservedName &&
						openingDayWriteNeedsMark(
							before,
							form,
							prior.operation,
							prior.write,
							tables,
						)) &&
				deepEqual(
					openingAssignment(before, form, operation.uuid, write),
					openingAssignment(doc, form, operation.uuid, write),
				)
			)
				continue;
			return {
				form,
				operation: operation.uuid,
				reason: "opening-day-column",
				message: upstream
					? "A value that supplies Date opened doesn’t fit its question or case property. You can choose a column that matches it."
					: "Date opened needs a date. You can choose a date column for the Hidden Value.",
			};
		}
	}
}

/** Keep exactly the mark differences from the document-only replay. */
function markCommands(
	before: BlueprintDoc,
	after: BlueprintDoc,
	forms: ReadonlySet<Uuid>,
) {
	const commands: Mutation[] = [];
	for (const form of forms) {
		const originals = openingWritesOf(before.forms[form]);
		const changed = openingWritesOf(after.forms[form]);
		if (!originals || !changed || originals === changed) continue;
		for (const [id, { operation, write }] of changed) {
			if (originals.get(id)?.write.reservedName === write.reservedName)
				continue;
			// A concurrent save can replace the expression at the same write
			// key. The correction only belongs to the assignment we checked.
			const assignment = openingAssignment(after, form, operation.uuid, write);
			if (!assignment) throw new Error("The checked opening day is missing.");
			commands.push({
				kind: "updateForm",
				uuid: form,
				patch: {},
				caseOperationPatch: {
					operation: "update-write",
					uuid: operation.uuid,
					key: caseWriteKeyOf(write),
					openingAssignmentDigest: openingAssignmentDigest(assignment),
					patch: { reservedName: write.reservedName ?? null },
				},
			});
		}
	}
	return commands;
}

/** The Project supplies types to this gate once. Subsequent replay on
 * another tab or during hydration uses only ordinary write commands. */
export function settleLookupCaseWrites(
	prepared: PreparedMutationCandidate,
	lookupContext: LookupValidationContext,
): PreparedMutationCandidate {
	const pending = prepared.pendingCaseWrites;
	const unavailable = lookupContext.kind === "unavailable";
	if (
		!pending ||
		(unavailable && !pending.local.size) ||
		prepared.casePropertyRenamePlan ||
		prepared.mutations.every(({ kind }) => kind === "holdPlacements")
	)
		return prepared;
	const { before } = pending;
	// In a document-only gate the answer can still need the exception at
	// its second destination. Do not guess a missing Project column type.
	const forms = unavailable ? new Set(pending.local.keys()) : pending.forms;
	const tables = lookupTypeIndex(lookupContext);
	const starting = applyMarks(
		prepared.nextDoc,
		unavailable ? pending.local : pending.implicit,
	);
	const plan = caseWriteMarkPlan(starting, forms, () => false, {
		tables,
		include: changedAssignments(before, prepared.nextDoc, tables),
	});
	if (!plan)
		return {
			...prepared,
			openingDayIssue: {
				form: forms.values().next().value,
				reason: "opening-day-cycle",
				message:
					"These opening dates depend on each other. You can choose a date that does not read the other case change.",
			},
		};
	const nextDoc = applyMarks(starting, plan);
	const issue = unavailable
		? undefined
		: invalidOpening(pending, nextDoc, tables);
	if (issue) return { ...prepared, openingDayIssue: issue };
	const patches = markCommands(prepared.nextDoc, nextDoc, forms);
	if (!patches.length) return prepared;
	const { pendingCaseWrites: _pending, ...settled } = prepared;
	const caseWritePatches = admitMutationBatch(patches);
	return {
		...settled,
		nextDoc,
		caseWritePatches,
		mutations: concatAdmittedMutationBatches(
			prepared.mutations,
			caseWritePatches,
		),
		results: [...prepared.results, ...patches.map(() => undefined)],
	};
}
